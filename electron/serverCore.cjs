const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { ServerDatabase, hashSecret, verifySecret, ensureDir, fsyncWriteAtomic } = require('./db.cjs');

function generatePairCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function getNetworkAddresses() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) {
        const isVpn = a.address.startsWith('100.') || /tailscale|zerotier|wireguard/i.test(name);
        list.push({ name, address: a.address, isVpn });
      }
    }
  }
  return list.sort((a, b) => Number(a.isVpn) - Number(b.isVpn));
}

function recordOrderLoyalty(db, order, customerId, now) {
  if (!customerId || order.loyalty_recorded) return;
  const cashbackRow = db.prepare("SELECT value FROM settings WHERE key = 'loyalty_cashback_pct'").get();
  const cashbackPct = Math.max(0, Number(cashbackRow?.value ?? 5));
  const earned = Math.floor((Number(order.total || 0) * cashbackPct) / 100);
  const used = Number(order.loyalty_points_used || 0);
  if (used > 0) {
    db.prepare('UPDATE customers SET loyalty_points = MAX(0, loyalty_points - ?) WHERE id = ?').run(used, customerId);
    db.prepare('INSERT INTO loyalty_transactions (customer_id, order_id, order_number, type, points, amount, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      customerId, order.id, order.order_number, 'spend', -used, order.loyalty_discount || used, `Списання бонусів у чеку ${order.order_number}`, now
    );
  }
  if (earned > 0) {
    db.prepare('UPDATE customers SET loyalty_points = loyalty_points + ? WHERE id = ?').run(earned, customerId);
    db.prepare('INSERT INTO loyalty_transactions (customer_id, order_id, order_number, type, points, amount, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      customerId, order.id, order.order_number, 'earn', earned, order.total, `Кешбек ${cashbackPct}% за чек ${order.order_number}`, now
    );
  }
  db.prepare('UPDATE orders SET loyalty_recorded = 1, loyalty_points_earned = ? WHERE id = ?').run(earned, order.id);
}

const MUTATION_CHANNELS = new Set([
  'users:create', 'users:update', 'settings:setMany', 'products:save', 'products:delete',
  'customers:save', 'loyalty:adjust', 'suppliers:save', 'orders:create', 'orders:update',
  'orders:updateStatus', 'purchases:create', 'stocktakes:create', 'stocktakes:updateItem',
  'stocktakes:addNewItem', 'stocktakes:submitForReview', 'stocktakes:approve',
  'expenses:create', 'expenses:delete', 'documents:save', 'import:bulk', 'audit:append',
]);

class MagazynServerEngine {
  constructor(dataDir, opts = {}) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'server_config.json');
    this.clientsPath = path.join(dataDir, 'clients.json');
    this.storeDb = null;
    this.httpServer = null;
    this.wss = null;
    this.sockets = new Map(); // clientId -> ws
    this.clients = new Map(); // clientId -> client record
    this.config = this.loadConfig(opts);
    this.rollingTimer = null;
    this.portError = null;
    this.onStateChange = opts.onStateChange || (() => {});
  }

  loadConfig(opts = {}) {
    ensureDir(this.dataDir);
    let cfg = {
      port: Number(opts.port || 4850),
      pairCode: generatePairCode(),
      rollingMinutes: 15,
      mirrorDir: '',
      autoStartWindows: false,
      lang: 'uk',
    };
    if (fs.existsSync(this.configPath)) {
      try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(this.configPath, 'utf8')) }; } catch {}
    } else {
      fsyncWriteAtomic(this.configPath, Buffer.from(JSON.stringify(cfg, null, 2), 'utf8'));
    }
    if (opts.port) cfg.port = Number(opts.port);
    return cfg;
  }

  saveConfig(patch = {}) {
    this.config = { ...this.config, ...patch };
    fsyncWriteAtomic(this.configPath, Buffer.from(JSON.stringify(this.config, null, 2), 'utf8'));
    this.setupRollingTimer();
    this.onStateChange();
    return this.config;
  }

  loadClients() {
    this.clients.clear();
    if (fs.existsSync(this.clientsPath)) {
      try {
        const arr = JSON.parse(fs.readFileSync(this.clientsPath, 'utf8'));
        for (const c of arr || []) {
          this.clients.set(c.clientId, { ...c, status: 'offline' });
        }
      } catch {}
    }
  }

  saveClients() {
    const arr = Array.from(this.clients.values());
    fsyncWriteAtomic(this.clientsPath, Buffer.from(JSON.stringify(arr, null, 2), 'utf8'));
    this.onStateChange();
  }

  registerClient(info) {
    const now = new Date().toISOString();
    const prev = this.clients.get(info.clientId) || {};
    if (prev.blocked) return { blocked: true };
    const rec = {
      clientId: info.clientId,
      userName: info.userName || prev.userName || 'Користувач',
      userRole: info.userRole || prev.userRole || 'staff',
      pcName: info.pcName || prev.pcName || 'PC',
      osInfo: info.osInfo || prev.osInfo || 'Windows',
      ip: info.ip || prev.ip || '',
      status: 'online',
      connectedAt: now,
      disconnectedAt: prev.disconnectedAt || null,
      blocked: false,
    };
    this.clients.set(rec.clientId, rec);
    this.saveClients();
    this.broadcast({ type: 'clients_updated', clients: this.listClients() });
    return { blocked: false, client: rec };
  }

  markClientOffline(clientId) {
    const rec = this.clients.get(clientId);
    if (!rec) return;
    rec.status = 'offline';
    rec.disconnectedAt = new Date().toISOString();
    this.clients.set(clientId, rec);
    this.saveClients();
    this.broadcast({ type: 'clients_updated', clients: this.listClients() });
  }

  kickOrBlockClient(clientId, block = false) {
    const rec = this.clients.get(clientId);
    if (rec) {
      rec.status = 'offline';
      rec.disconnectedAt = new Date().toISOString();
      if (block) rec.blocked = true;
      this.clients.set(clientId, rec);
      this.saveClients();
    }
    const ws = this.sockets.get(clientId);
    if (ws) {
      try { ws.send(JSON.stringify({ type: 'kicked', blocked: block })); } catch {}
      try { ws.close(); } catch {}
      this.sockets.delete(clientId);
    }
    this.broadcast({ type: 'clients_updated', clients: this.listClients() });
    return { ok: true };
  }

  unblockClient(clientId) {
    const rec = this.clients.get(clientId);
    if (rec) {
      rec.blocked = false;
      this.clients.set(clientId, rec);
      this.saveClients();
    }
    return { ok: true };
  }

  listClients() {
    return Array.from(this.clients.values()).sort((a, b) => {
      if (a.status !== b.status) return a.status === 'online' ? -1 : 1;
      return (b.connectedAt || '').localeCompare(a.connectedAt || '');
    });
  }

  broadcast(payload) {
    const msg = JSON.stringify(payload);
    for (const ws of this.sockets.values()) {
      if (ws.readyState === 1) {
        try { ws.send(msg); } catch {}
      }
    }
  }

  setupRollingTimer() {
    if (this.rollingTimer) clearInterval(this.rollingTimer);
    const ms = Math.max(5, Number(this.config.rollingMinutes || 15)) * 60 * 1000;
    this.rollingTimer = setInterval(() => {
      if (this.storeDb?.db?.dirty) {
        this.storeDb.createBackup('rolling', 'auto', this.config.mirrorDir);
        this.onStateChange();
      }
    }, ms);
  }

  handleDbCall(channel, payload = {}, meta = {}) {
    const db = this.storeDb.db;
    const now = new Date().toISOString();
    const actor = payload.__user || null;
    const pcName = meta.pcName || payload.__pcName || '';

    let result;
    switch (channel) {
      case 'users:listPublic':
        result = db.prepare('SELECT id, name, role, avatar_color, is_active, created_at FROM users WHERE is_active = 1 ORDER BY role ASC, id ASC').all();
        break;
      case 'users:listAll':
        result = db.prepare('SELECT id, name, role, avatar_color, is_active, created_at FROM users ORDER BY id ASC').all();
        break;
      case 'users:login': {
        const user = db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(payload.userId);
        if (!user) return { ok: false, error: 'user_not_found' };
        const ok = payload.mode === 'pin'
          ? verifySecret(payload.secret, user.pin_hash)
          : (verifySecret(payload.secret, user.password_hash) || verifySecret(payload.secret, user.pin_hash));
        if (!ok) return { ok: false, error: 'invalid_credentials' };
        this.storeDb.logAudit(user, 'auth.login', 'user', user.id, { mode: payload.mode || 'password', pcName });
        result = { ok: true, user: { id: user.id, name: user.name, role: user.role, avatar_color: user.avatar_color } };
        break;
      }
      case 'users:verifyAdmin': {
        const admins = db.prepare("SELECT * FROM users WHERE role = 'admin' AND is_active = 1").all();
        const found = admins.find(a => verifySecret(payload.secret, a.password_hash) || verifySecret(payload.secret, a.pin_hash));
        result = found ? { ok: true, admin: { id: found.id, name: found.name, role: found.role } } : { ok: false };
        break;
      }
      case 'users:create': {
        const res = db.prepare('INSERT INTO users (name, role, password_hash, pin_hash, avatar_color, is_active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)').run(
          payload.name, payload.role === 'admin' ? 'admin' : 'staff', hashSecret(payload.password || '1234'), hashSecret(payload.pin || '0000'), payload.avatar_color || '#6366F1', now
        );
        this.storeDb.logAudit(actor, 'user.create', 'user', res.lastInsertRowid, { name: payload.name, role: payload.role });
        result = { ok: true, id: Number(res.lastInsertRowid) };
        break;
      }
      case 'users:update': {
        const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.id);
        if (!existing) return { ok: false };
        if (existing.role === 'admin' && (payload.role === 'staff' || payload.is_active === 0)) {
          const activeAdmins = db.prepare("SELECT COUNT(*) as c FROM users WHERE role = 'admin' AND is_active = 1").get().c;
          if (activeAdmins <= 1) return { ok: false, error: 'cannot_remove_last_admin' };
        }
        const pw = payload.password ? hashSecret(payload.password) : existing.password_hash;
        const pin = payload.pin ? hashSecret(payload.pin) : existing.pin_hash;
        db.prepare('UPDATE users SET name=?, role=?, password_hash=?, pin_hash=?, is_active=? WHERE id=?').run(
          payload.name ?? existing.name, payload.role ?? existing.role, pw, pin, payload.is_active ?? existing.is_active, payload.id
        );
        result = { ok: true };
        break;
      }
      case 'settings:getAll': {
        const rows = db.prepare('SELECT key, value FROM settings').all();
        result = Object.fromEntries(rows.map(r => [r.key, r.value]));
        break;
      }
      case 'settings:setMany': {
        const stmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
        db.transaction(() => {
          for (const [k, v] of Object.entries(payload.values || {})) stmt.run(k, String(v ?? ''));
        })();
        result = { ok: true };
        break;
      }
      case 'products:list': {
        const isAdmin = payload.role === 'admin';
        const rows = db.prepare('SELECT * FROM products ORDER BY id DESC').all();
        result = isAdmin ? rows : rows.map(r => ({ ...r, cost_price: null }));
        break;
      }
      case 'products:save': {
        const p = payload.product;
        if (p.id) {
          db.prepare('UPDATE products SET sku=?, barcode=?, name=?, category=?, cost_price=?, sale_price=?, stock_qty=?, min_stock=?, status=?, unit=?, image_data=?, updated_at=? WHERE id=?').run(
            p.sku, p.barcode || '', p.name, p.category || 'Загальне', Number(p.cost_price || 0), Number(p.sale_price || 0),
            Number(p.stock_qty || 0), Number(p.min_stock || 0), p.status || 'active', p.unit || 'шт', p.image_data || '', now, p.id
          );
          this.storeDb.logAudit(actor, 'product.update', 'product', p.id, { name: p.name, stock_qty: p.stock_qty, pcName });
          result = { ok: true, id: p.id };
        } else {
          const sku = p.sku || `SKU-${Date.now().toString().slice(-5)}`;
          const res = db.prepare('INSERT INTO products (sku, barcode, name, category, cost_price, sale_price, stock_qty, min_stock, status, unit, image_data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
            sku, p.barcode || '', p.name, p.category || 'Загальне', Number(p.cost_price || 0), Number(p.sale_price || 0),
            Number(p.stock_qty || 0), Number(p.min_stock || 5), p.status || 'active', p.unit || 'шт', p.image_data || '', now
          );
          this.storeDb.logAudit(actor, 'product.create', 'product', res.lastInsertRowid, { name: p.name, sku, pcName });
          result = { ok: true, id: Number(res.lastInsertRowid) };
        }
        break;
      }
      case 'products:delete':
        db.prepare('DELETE FROM products WHERE id = ?').run(payload.id);
        this.storeDb.logAudit(actor, 'product.delete', 'product', payload.id, { pcName });
        result = { ok: true };
        break;
      case 'customers:list':
        result = db.prepare('SELECT * FROM customers ORDER BY id DESC').all();
        break;
      case 'customers:save': {
        const c = payload.customer;
        if (c.id) {
          db.prepare('UPDATE customers SET name=?, phone=?, email=?, social_handle=?, address=?, notes=?, loyalty_discount_pct=?, is_vip=? WHERE id=?').run(
            c.name, c.phone || '', c.email || '', c.social_handle || '', c.address || '', c.notes || '', Number(c.loyalty_discount_pct || 0), c.is_vip ? 1 : 0, c.id
          );
          result = { ok: true, id: c.id };
        } else {
          const res = db.prepare('INSERT INTO customers (name, phone, email, social_handle, address, notes, loyalty_points, loyalty_discount_pct, is_vip, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)').run(
            c.name, c.phone || '', c.email || '', c.social_handle || '', c.address || '', c.notes || '', Number(c.loyalty_discount_pct || 0), c.is_vip ? 1 : 0, now
          );
          result = { ok: true, id: Number(res.lastInsertRowid) };
        }
        break;
      }
      case 'loyalty:list':
        result = db.prepare('SELECT lt.*, c.name as customer_name, c.phone as customer_phone FROM loyalty_transactions lt LEFT JOIN customers c ON c.id = lt.customer_id ORDER BY lt.id DESC LIMIT 200').all();
        break;
      case 'loyalty:adjust': {
        const pts = Number(payload.points || 0);
        db.prepare('UPDATE customers SET loyalty_points = MAX(0, loyalty_points + ?) WHERE id = ?').run(pts, payload.customer_id);
        db.prepare('INSERT INTO loyalty_transactions (customer_id, order_id, order_number, type, points, amount, description, created_at) VALUES (?, NULL, NULL, ?, ?, 0, ?, ?)').run(
          payload.customer_id, pts >= 0 ? 'earn' : 'spend', pts, payload.description || 'Коригування', now
        );
        result = { ok: true };
        break;
      }
      case 'suppliers:list':
        result = db.prepare('SELECT * FROM suppliers ORDER BY id DESC').all();
        break;
      case 'suppliers:save': {
        const s = payload.supplier;
        if (s.id) {
          db.prepare('UPDATE suppliers SET name=?, contact_name=?, phone=?, email=?, payment_terms=?, notes=?, balance=? WHERE id=?').run(
            s.name, s.contact_name || '', s.phone || '', s.email || '', s.payment_terms || '', s.notes || '', Number(s.balance || 0), s.id
          );
          result = { ok: true, id: s.id };
        } else {
          const res = db.prepare('INSERT INTO suppliers (name, contact_name, phone, email, payment_terms, notes, balance, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            s.name, s.contact_name || '', s.phone || '', s.email || '', s.payment_terms || '', s.notes || '', Number(s.balance || 0), now
          );
          result = { ok: true, id: Number(res.lastInsertRowid) };
        }
        break;
      }
      case 'orders:list': {
        const isAdmin = payload.role === 'admin';
        const orders = db.prepare(`
          SELECT o.*, COALESCE(c.name, NULLIF(o.customer_name_override, '')) as customer_name, u.name as user_name
          FROM orders o
          LEFT JOIN customers c ON c.id = o.customer_id
          LEFT JOIN users u ON u.id = o.user_id
          ORDER BY o.id DESC
        `).all();
        const itemStmt = db.prepare('SELECT * FROM order_items WHERE order_id = ?');
        result = orders.map(o => ({
          ...o,
          total_cost: isAdmin ? o.total_cost : null,
          items: itemStmt.all(o.id).map(it => isAdmin ? it : { ...it, unit_cost: null }),
        }));
        break;
      }
      case 'orders:create': {
        const {
          customer_id, status = 'paid', payment_method = 'cash', payment_status = 'paid_full',
          paid_amount = 0, discount = 0, loyalty_discount = 0, loyalty_points_used = 0,
          delivery_enabled = 0, delivery_service = '', delivery_type = 'branch',
          delivery_tracking = '', delivery_address = '', notes = '', items = [],
          source = 'store', recipient_name = '', recipient_phone = '', payments_json = '[]',
          delivery_cost = 0, gift_wrap_cost = 0, customer_name_override = '', custom_status_label = '',
        } = payload;
        const shouldDeduct = status === 'paid' || status === 'completed';
        result = db.transaction(() => {
          let subtotal = 0, totalCost = 0;
          const enriched = items.map(it => {
            const prod = it.product_id ? db.prepare('SELECT * FROM products WHERE id = ?').get(it.product_id) : null;
            const unitPrice = Number(it.unit_price ?? prod?.sale_price ?? 0);
            const unitCost = Number(prod?.cost_price ?? 0);
            const qty = Number(it.qty || 1);
            const itemDisc = Number(it.discount || 0);
            subtotal += Math.max(0, unitPrice * qty - itemDisc);
            totalCost += unitCost * qty;
            return { ...it, product_name: it.product_name || prod?.name || 'Товар', sku: prod?.sku || '', qty, unit_price: unitPrice, unit_cost: unitCost, discount: itemDisc };
          });
          const total = Math.max(0, subtotal - Number(discount || 0) - Number(loyalty_discount || 0) + Number(delivery_cost || 0) + Number(gift_wrap_cost || 0));
          const safePaid = payment_status === 'paid_full' ? total : payment_status === 'unpaid' || payment_status === 'cod' ? 0 : Math.min(total, Number(paid_amount || 0));
          const orderNo = `ORD-${new Date().getFullYear()}-${String(Date.now()).slice(-4)}${Math.floor(Math.random() * 9)}`;
          const res = db.prepare(`
            INSERT INTO orders (order_number, customer_id, user_id, status, payment_method, payment_status, paid_amount, subtotal, discount, loyalty_discount, loyalty_points_used, loyalty_points_earned, total, total_cost, delivery_enabled, delivery_service, delivery_type, delivery_tracking, delivery_address, notes, stock_deducted, loyalty_recorded, source, recipient_name, recipient_phone, payments_json, delivery_cost, gift_wrap_cost, customer_name_override, custom_status_label, pc_name, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            orderNo, customer_id || null, actor?.id ?? null, status, payment_method, payment_status, safePaid, subtotal,
            Number(discount || 0), Number(loyalty_discount || 0), Number(loyalty_points_used || 0), total, totalCost,
            delivery_enabled ? 1 : 0, delivery_service || '', delivery_type || 'branch', delivery_tracking || '', delivery_address || '', notes, shouldDeduct ? 1 : 0,
            source || 'store', recipient_name || '', recipient_phone || '', typeof payments_json === 'string' ? payments_json : JSON.stringify(payments_json || []),
            Number(delivery_cost || 0), Number(gift_wrap_cost || 0), customer_name_override || '', custom_status_label || '', pcName, now
          );
          const orderId = Number(res.lastInsertRowid);
          const insItem = db.prepare('INSERT INTO order_items (order_id, product_id, product_name, sku, qty, unit_price, unit_cost, discount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
          const decStock = db.prepare('UPDATE products SET stock_qty = stock_qty - ?, updated_at = ? WHERE id = ?');
          for (const it of enriched) {
            insItem.run(orderId, it.product_id || null, it.product_name, it.sku, it.qty, it.unit_price, it.unit_cost, it.discount || 0);
            if (shouldDeduct && it.product_id) decStock.run(it.qty, now, it.product_id);
          }
          if (shouldDeduct && customer_id) {
            db.prepare('UPDATE customers SET total_spent = total_spent + ?, last_purchase_at = ? WHERE id = ?').run(total, now, customer_id);
            recordOrderLoyalty(db, { id: orderId, order_number: orderNo, total, loyalty_discount, loyalty_points_used, loyalty_recorded: 0 }, customer_id, now);
          }
          this.storeDb.logAudit(actor, 'order.create', 'order', orderId, { orderNo, total, status, pcName });
          return { ok: true, id: orderId, order_number: orderNo, total };
        })();
        break;
      }
      case 'orders:update': {
        const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(payload.id);
        if (!order) return { ok: false, error: 'order_not_found' };
        const oldItems = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
        const patch = payload.patch || {};
        const nextItemsRaw = Array.isArray(payload.items) ? payload.items : null;
        result = db.transaction(() => {
          const nextStatus = patch.status !== undefined ? patch.status : order.status;
          const nextDeduct = (nextStatus === 'paid' || nextStatus === 'completed') ? 1 : 0;
          const wasDeduct = order.stock_deducted ? 1 : 0;
          let finalItems = oldItems;
          if (nextItemsRaw) {
            finalItems = nextItemsRaw.map(it => {
              const prod = it.product_id ? db.prepare('SELECT * FROM products WHERE id = ?').get(it.product_id) : null;
              return {
                product_id: it.product_id || null,
                product_name: it.product_name || prod?.name || 'Товар',
                sku: it.sku || prod?.sku || '',
                qty: Math.max(1, Number(it.qty || 1)),
                unit_price: Number(it.unit_price ?? prod?.sale_price ?? 0),
                unit_cost: it.unit_cost != null ? Number(it.unit_cost) : Number(prod?.cost_price ?? 0),
                discount: Math.max(0, Number(it.discount || 0)),
              };
            });
          }
          const oldMap = new Map();
          if (wasDeduct) for (const it of oldItems) if (it.product_id) oldMap.set(it.product_id, (oldMap.get(it.product_id) || 0) + Number(it.qty || 0));
          const newMap = new Map();
          if (nextDeduct) for (const it of finalItems) if (it.product_id) newMap.set(it.product_id, (newMap.get(it.product_id) || 0) + Number(it.qty || 0));
          for (const pid of new Set([...oldMap.keys(), ...newMap.keys()])) {
            const delta = (newMap.get(pid) || 0) - (oldMap.get(pid) || 0);
            if (delta !== 0) db.prepare('UPDATE products SET stock_qty = stock_qty - ?, updated_at = ? WHERE id = ?').run(delta, now, pid);
          }
          if (nextItemsRaw) {
            db.prepare('DELETE FROM order_items WHERE order_id = ?').run(order.id);
            const insItem = db.prepare('INSERT INTO order_items (order_id, product_id, product_name, sku, qty, unit_price, unit_cost, discount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
            for (const it of finalItems) insItem.run(order.id, it.product_id, it.product_name, it.sku, it.qty, it.unit_price, it.unit_cost, it.discount || 0);
          }
          const subtotal = finalItems.reduce((s, it) => s + Math.max(0, Number(it.qty || 1) * Number(it.unit_price || 0) - Number(it.discount || 0)), 0);
          const totalCost = finalItems.reduce((s, it) => s + Number(it.qty || 1) * Number(it.unit_cost || 0), 0);
          const nextDiscount = patch.discount !== undefined ? Number(patch.discount || 0) : Number(order.discount || 0);
          const nextLoyaltyDisc = patch.loyalty_discount !== undefined ? Number(patch.loyalty_discount || 0) : Number(order.loyalty_discount || 0);
          const nextDelCost = patch.delivery_cost !== undefined ? Number(patch.delivery_cost || 0) : Number(order.delivery_cost || 0);
          const nextGift = patch.gift_wrap_cost !== undefined ? Number(patch.gift_wrap_cost || 0) : Number(order.gift_wrap_cost || 0);
          const total = Math.max(0, subtotal - nextDiscount - nextLoyaltyDisc + nextDelCost + nextGift);
          let nextPayJson = patch.payments_json !== undefined ? (typeof patch.payments_json === 'string' ? patch.payments_json : JSON.stringify(patch.payments_json)) : (order.payments_json || '[]');
          let nextPayMethod = patch.payment_method !== undefined ? patch.payment_method : order.payment_method;
          let nextPayStatus = patch.payment_status !== undefined ? patch.payment_status : order.payment_status;
          let nextPaid = patch.paid_amount !== undefined ? Number(patch.paid_amount || 0) : Number(order.paid_amount || 0);
          if (patch.payments_json !== undefined) {
            try {
              const arr = typeof patch.payments_json === 'string' ? JSON.parse(patch.payments_json) : patch.payments_json;
              if (Array.isArray(arr)) {
                nextPaid = arr.reduce((s, p) => s + Number(p.amount || 0), 0);
                if (arr.length > 0) nextPayMethod = arr[0].method || nextPayMethod;
                nextPayStatus = arr.length === 0 ? 'unpaid' : arr.some(p => p.type === 'cod') && nextPaid === 0 ? 'cod' : nextPaid >= total && total > 0 ? 'paid_full' : 'partial';
              }
            } catch {}
          }
          db.prepare(`
            UPDATE orders SET customer_id=?, user_id=?, status=?, payment_method=?, payment_status=?, paid_amount=?, subtotal=?, discount=?, loyalty_discount=?, total=?, total_cost=?, delivery_enabled=?, delivery_service=?, delivery_type=?, delivery_tracking=?, delivery_address=?, notes=?, stock_deducted=?, source=?, recipient_name=?, recipient_phone=?, payments_json=?, delivery_cost=?, gift_wrap_cost=?, customer_name_override=?, custom_status_label=?, created_at=? WHERE id=?
          `).run(
            patch.customer_id !== undefined ? (patch.customer_id || null) : order.customer_id,
            patch.user_id !== undefined ? (patch.user_id || null) : order.user_id,
            nextStatus, nextPayMethod, nextPayStatus, nextPaid, subtotal, nextDiscount, nextLoyaltyDisc, total, totalCost,
            patch.delivery_enabled !== undefined ? (patch.delivery_enabled ? 1 : 0) : order.delivery_enabled,
            patch.delivery_service ?? order.delivery_service ?? '',
            patch.delivery_type ?? order.delivery_type ?? 'branch',
            patch.delivery_tracking ?? order.delivery_tracking ?? '',
            patch.delivery_address ?? order.delivery_address ?? '',
            patch.notes ?? order.notes ?? '',
            nextDeduct,
            patch.source ?? order.source ?? 'store',
            patch.recipient_name ?? order.recipient_name ?? '',
            patch.recipient_phone ?? order.recipient_phone ?? '',
            nextPayJson, nextDelCost, nextGift,
            patch.customer_name_override ?? order.customer_name_override ?? '',
            patch.custom_status_label ?? order.custom_status_label ?? '',
            patch.created_at || order.created_at,
            order.id
          );
          this.storeDb.logAudit(actor, 'order.update', 'order', order.id, { patch, pcName });
          return { ok: true, id: order.id, total };
        })();
        break;
      }
      case 'orders:updateStatus':
        result = this.handleDbCall('orders:update', { id: payload.id, patch: { status: payload.status }, __user: actor }, meta);
        break;
      case 'purchases:list': {
        const rows = db.prepare('SELECT p.*, s.name as supplier_name, u.name as user_name FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id LEFT JOIN users u ON u.id = p.user_id ORDER BY p.id DESC').all();
        const itemStmt = db.prepare('SELECT * FROM purchase_items WHERE purchase_id = ?');
        result = rows.map(r => ({ ...r, items: itemStmt.all(r.id) }));
        break;
      }
      case 'purchases:create': {
        const { supplier_id, status = 'received', notes = '', items = [] } = payload;
        result = db.transaction(() => {
          const total = items.reduce((s, it) => s + Number(it.qty || 0) * Number(it.unit_cost || 0), 0);
          const docNo = `PR-${new Date().getFullYear()}-${String(Date.now()).slice(-4)}`;
          const purId = Number(db.prepare('INSERT INTO purchases (supplier_id, user_id, doc_number, total, status, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(supplier_id || null, actor?.id ?? null, docNo, total, status, notes, now).lastInsertRowid);
          const ins = db.prepare('INSERT INTO purchase_items (purchase_id, product_id, product_name, qty, unit_cost) VALUES (?, ?, ?, ?, ?)');
          for (const it of items) {
            ins.run(purId, it.product_id || null, it.product_name || 'Товар', Number(it.qty || 0), Number(it.unit_cost || 0));
            if (status === 'received' && it.product_id) db.prepare('UPDATE products SET stock_qty = stock_qty + ?, cost_price = ?, updated_at = ? WHERE id = ?').run(Number(it.qty || 0), Number(it.unit_cost || 0), now, it.product_id);
          }
          if (status === 'received' && supplier_id) db.prepare('UPDATE suppliers SET balance = balance - ? WHERE id = ?').run(total, supplier_id);
          return { ok: true, id: purId, doc_number: docNo };
        })();
        break;
      }
      case 'stocktakes:list':
        result = db.prepare('SELECT st.*, u.name as user_name FROM stocktakes st LEFT JOIN users u ON u.id = st.user_id ORDER BY st.id DESC').all();
        break;
      case 'stocktakes:get': {
        const st = db.prepare('SELECT * FROM stocktakes WHERE id = ?').get(payload.id);
        result = st ? { ...st, items: db.prepare('SELECT * FROM stocktake_items WHERE stocktake_id = ? ORDER BY id ASC').all(st.id) } : null;
        break;
      }
      case 'stocktakes:create': {
        const { title, blind_mode = 0 } = payload;
        result = db.transaction(() => {
          const products = db.prepare('SELECT * FROM products').all();
          const totalExpected = products.filter(p => p.status !== 'discontinued').reduce((s, p) => s + Number(p.stock_qty || 0), 0);
          const stId = Number(db.prepare("INSERT INTO stocktakes (title, user_id, status, blind_mode, total_expected_qty, total_actual_qty, scanner_count, manual_count, started_at) VALUES (?, ?, 'in_progress', ?, ?, 0, 0, 0, ?)").run(title || `Переоблік`, actor?.id ?? null, blind_mode ? 1 : 0, totalExpected, now).lastInsertRowid);
          const ins = db.prepare("INSERT INTO stocktake_items (stocktake_id, product_id, sku, barcode, name, category, expected_qty, actual_qty, cost_price, sale_price, scan_source, is_new_item, was_restored, is_discontinued, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'none', 0, 0, ?, ?)");
          for (const p of products) ins.run(stId, p.id, p.sku, p.barcode, p.name, p.category, p.stock_qty, p.cost_price, p.sale_price, p.status === 'discontinued' ? 1 : 0, now);
          return { ok: true, id: stId };
        })();
        break;
      }
      case 'stocktakes:updateItem': {
        const item = db.prepare('SELECT * FROM stocktake_items WHERE id = ?').get(payload.item_id);
        if (!item) return { ok: false };
        db.prepare('UPDATE stocktake_items SET actual_qty=?, scan_source=?, was_restored=?, updated_at=? WHERE id=?').run(Number(payload.actual_qty), payload.scan_source || 'manual', payload.was_restored ? 1 : item.was_restored, now, payload.item_id);
        const totalActual = db.prepare('SELECT COALESCE(SUM(actual_qty),0) as s FROM stocktake_items WHERE stocktake_id = ?').get(item.stocktake_id).s;
        db.prepare('UPDATE stocktakes SET total_actual_qty=? WHERE id=?').run(totalActual, item.stocktake_id);
        result = { ok: true };
        break;
      }
      case 'stocktakes:approve': {
        const st = db.prepare('SELECT * FROM stocktakes WHERE id = ?').get(payload.id);
        if (!st) return { ok: false };
        const items = db.prepare('SELECT * FROM stocktake_items WHERE stocktake_id = ?').all(st.id);
        db.transaction(() => {
          for (const it of items) {
            if (it.product_id) db.prepare('UPDATE products SET stock_qty=?, updated_at=? WHERE id=?').run(it.actual_qty, now, it.product_id);
          }
          db.prepare("UPDATE stocktakes SET status='approved', approved_by=?, approved_at=? WHERE id=?").run(actor?.id ?? null, now, st.id);
        })();
        result = { ok: true };
        break;
      }
      case 'expenses:list':
        result = payload.role === 'admin' ? db.prepare('SELECT e.*, u.name as user_name FROM expenses e LEFT JOIN users u ON u.id = e.user_id ORDER BY e.date DESC, e.id DESC').all() : [];
        break;
      case 'expenses:create':
        db.prepare('INSERT INTO expenses (user_id, category, amount, description, date, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(actor?.id ?? null, payload.category || 'Інше', Number(payload.amount || 0), payload.description || '', payload.date || now.slice(0, 10), now);
        result = { ok: true };
        break;
      case 'expenses:delete':
        db.prepare('DELETE FROM expenses WHERE id = ?').run(payload.id);
        result = { ok: true };
        break;
      case 'documents:list':
        result = db.prepare('SELECT * FROM documents ORDER BY id DESC').all();
        break;
      case 'audit:list':
        result = payload.role === 'admin' ? db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200').all() : [];
        break;
      case 'audit:append':
        this.storeDb.logAudit(actor, payload.action || 'hq.action', payload.entity_type || 'system', payload.entity_id || '', { ...(payload.details || {}), pcName });
        result = { ok: true };
        break;
      case 'backups:list': {
        const b = this.storeDb.listBackups();
        result = [...b.permanent, ...b.rolling].map(x => ({ ...x, isAuto: x.tier === 'rolling' }));
        break;
      }
      case 'backups:create':
        result = this.storeDb.createBackup('permanent', payload.label || 'manual', this.config.mirrorDir);
        break;
      case 'system:integrity':
        result = { ok: this.storeDb.integrity === 'ok', result: this.storeDb.integrity };
        break;
      default:
        throw new Error(`Unknown channel: ${channel}`);
    }

    if (MUTATION_CHANNELS.has(channel)) {
      const ev = this.storeDb.appendEvent({
        channel,
        actor: actor ? { id: actor.id, name: actor.name, role: actor.role } : null,
        pcName,
        clientId: meta.clientId || 'local',
        resultId: result?.id ?? null,
      });
      this.broadcast({ type: 'data_changed', event: ev });
      this.onStateChange();
    }
    return result;
  }

  getAdminOverview() {
    const db = this.storeDb.db;
    const today = new Date().toISOString().slice(0, 10);
    const products = db.prepare('SELECT id, sku, barcode, name, category, stock_qty, min_stock, sale_price, cost_price, unit, status, image_data, updated_at FROM products ORDER BY name ASC').all();
    const rawOrders = db.prepare(`
      SELECT o.*, COALESCE(c.name, NULLIF(o.customer_name_override, '')) as customer_name, u.name as user_name
      FROM orders o
      LEFT JOIN customers c ON c.id = o.customer_id
      LEFT JOIN users u ON u.id = o.user_id
      ORDER BY o.id DESC LIMIT 300
    `).all();
    const itemStmt = db.prepare('SELECT * FROM order_items WHERE order_id = ?');
    const orders = rawOrders.map(o => ({ ...o, items: itemStmt.all(o.id) }));
    const users = db.prepare('SELECT id, name, role, avatar_color, is_active FROM users WHERE is_active = 1 ORDER BY id ASC').all();
    const auditLogs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 120').all();
    const settingsRows = db.prepare("SELECT key, value FROM settings WHERE key IN ('warehouses_json', 'warehouse_stock_json', 'store_price_overrides_json', 'stock_movements_json', 'currency')").all();
    const sMap = Object.fromEntries(settingsRows.map(r => [r.key, r.value]));
    let warehouses = [{ id: 'main', name: 'Основний склад' }, { id: 'shop', name: 'Магазин' }];
    try { const w = JSON.parse(sMap.warehouses_json || '[]'); if (w.length) warehouses = w; } catch {}
    let whStock = {};
    try { whStock = JSON.parse(sMap.warehouse_stock_json || '{}'); } catch {}
    let storePriceOverrides = {};
    try { storePriceOverrides = JSON.parse(sMap.store_price_overrides_json || '{}'); } catch {}
    let stockMovements = [];
    try { stockMovements = JSON.parse(sMap.stock_movements_json || '[]'); } catch {}

    const todayOrders = orders.filter(o => (o.created_at || '').startsWith(today) && o.status !== 'cancelled');
    const byPoint = {};
    for (const o of todayOrders) {
      const key = `${o.pc_name || 'Головний ПК'} · ${o.user_name || 'Адмін'}`;
      if (!byPoint[key]) byPoint[key] = { label: key, pcName: o.pc_name || 'Головний ПК', userName: o.user_name || 'Адмін', ordersCount: 0, revenue: 0, cost: 0, profit: 0 };
      byPoint[key].ordersCount++;
      byPoint[key].revenue += Number(o.total || 0);
      byPoint[key].cost += Number(o.total_cost || 0);
      byPoint[key].profit = byPoint[key].revenue - byPoint[key].cost;
    }

    return {
      ok: true,
      serverTime: new Date().toISOString(),
      integrity: this.storeDb.integrity,
      warehouses,
      warehouseStock: whStock,
      storePriceOverrides,
      stockMovements,
      products,
      users,
      auditLogs,
      liveOrders: orders,
      todayStats: {
        ordersCount: todayOrders.length,
        revenue: todayOrders.reduce((s, o) => s + Number(o.total || 0), 0),
        profit: todayOrders.reduce((s, o) => s + (Number(o.total || 0) - Number(o.total_cost || 0)), 0),
        byPoint: Object.values(byPoint),
      },
      clients: this.listClients(),
    };
  }

  readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', c => {
        total += c.length;
        if (total > 80 * 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  checkAuth(req) {
    const code = req.headers['x-pair-code'];
    const clientId = String(req.headers['x-client-id'] || '');
    if (String(code || '') !== String(this.config.pairCode)) return { ok: false, status: 401, error: 'invalid_pair_code' };
    if (clientId && this.clients.get(clientId)?.blocked) return { ok: false, status: 403, error: 'client_blocked' };
    return { ok: true, clientId };
  }

  async start() {
    this.storeDb = await ServerDatabase.open(this.dataDir);
    this.loadClients();
    this.setupRollingTimer();

    this.httpServer = http.createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-pair-code, x-client-id, x-pc-name, x-user-role');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const sendJson = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };

      try {
        if (url.pathname === '/api/health' && req.method === 'GET') {
          return sendJson(200, {
            ok: true,
            name: 'Сервер Магазин Pro',
            version: '1.0.0',
            integrity: this.storeDb.integrity,
            onlineClients: this.listClients().filter(c => c.status === 'online').length,
          });
        }

        if (url.pathname === '/api/pair/verify' && req.method === 'POST') {
          const body = JSON.parse((await this.readBody(req)).toString('utf8') || '{}');
          if (String(body.code || '').trim() !== String(this.config.pairCode)) {
            return sendJson(401, { ok: false, error: 'Невірний код підключення' });
          }
          const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
          const reg = this.registerClient({
            clientId: body.clientId || `pc_${Date.now()}`,
            userName: body.userName || 'Користувач',
            userRole: body.userRole || 'staff',
            pcName: body.pcName || 'Windows PC',
            osInfo: body.osInfo || 'Windows',
            ip,
          });
          if (reg.blocked) return sendJson(403, { ok: false, error: 'Цей компʼютер заблоковано на сервері' });
          return sendJson(200, { ok: true, serverVersion: '1.0.0', integrity: this.storeDb.integrity, client: reg.client });
        }

        const auth = this.checkAuth(req);
        if (!auth.ok) return sendJson(auth.status, { ok: false, error: auth.error });

        if (url.pathname === '/api/db/call' && req.method === 'POST') {
          const body = JSON.parse((await this.readBody(req)).toString('utf8') || '{}');
          const pcName = decodeURIComponent(String(req.headers['x-pc-name'] || ''));
          const data = this.handleDbCall(body.channel, body.payload || {}, { clientId: auth.clientId, pcName });
          return sendJson(200, { ok: true, data });
        }

        if (url.pathname === '/api/sync/flush-queue' && req.method === 'POST') {
          const body = JSON.parse((await this.readBody(req)).toString('utf8') || '{}');
          const pcName = decodeURIComponent(String(req.headers['x-pc-name'] || ''));
          const items = Array.isArray(body.actions) ? body.actions : [];
          const results = [];
          for (const act of items) {
            try {
              const r = this.handleDbCall(act.channel, act.payload || {}, { clientId: auth.clientId, pcName });
              results.push({ id: act.id, ok: true, data: r });
            } catch (e) {
              results.push({ id: act.id, ok: false, error: e.message });
            }
          }
          return sendJson(200, { ok: true, processed: results.length, results });
        }

        if (url.pathname === '/api/sync/pull-db' && req.method === 'GET') {
          const buf = this.storeDb.db.exportBuffer();
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
          res.end(buf);
          return;
        }

        if (url.pathname === '/api/sync/push-db' && req.method === 'POST') {
          const buf = await this.readBody(req);
          const out = this.storeDb.replaceDatabaseBuffer(buf, this.config.mirrorDir);
          this.storeDb.appendEvent({ channel: 'sync.push_db', clientId: auth.clientId, sizeBytes: buf.length });
          this.broadcast({ type: 'data_changed', event: { channel: 'sync.push_db' } });
          return sendJson(200, out);
        }

        if (url.pathname === '/api/admin/overview' && req.method === 'GET') {
          if (req.headers['x-user-role'] !== 'admin') return sendJson(403, { ok: false, error: 'admin_only' });
          return sendJson(200, this.getAdminOverview());
        }

        if (url.pathname === '/api/admin/kick-client' && req.method === 'POST') {
          if (req.headers['x-user-role'] !== 'admin') return sendJson(403, { ok: false, error: 'admin_only' });
          const body = JSON.parse((await this.readBody(req)).toString('utf8') || '{}');
          const targetId = String(body.clientId || '');
          const actor = body.adminUser || { name: 'Адміністратор', role: 'admin' };
          const ws = this.sockets.get(targetId);
          if (ws) {
            try { ws.send(JSON.stringify({ type: 'kicked', by: actor.name })); } catch {}
            try { ws.close(4002, 'Kicked by Admin'); } catch {}
            this.sockets.delete(targetId);
          }
          const rec = this.clients.get(targetId);
          this.markClientOffline(targetId);
          this.storeDb.logAudit(actor, 'session.kick', 'client', targetId, { pcName: rec?.pcName || targetId, userName: rec?.userName || '' });
          this.broadcast({ type: 'clients_updated', clients: this.listClients() });
          this.onStateChange();
          return sendJson(200, { ok: true, clientId: targetId });
        }

        sendJson(404, { ok: false, error: 'not_found' });
      } catch (e) {
        sendJson(500, { ok: false, error: e.message });
      }
    });

    this.wss = new WebSocketServer({ server: this.httpServer });
    this.wss.on('error', () => {});
    this.wss.on('connection', (ws, req) => {
      const url = new URL(req.url, 'http://localhost');
      const code = url.searchParams.get('code') || '';
      const clientId = url.searchParams.get('clientId') || `ws_${Date.now()}`;
      const pcName = url.searchParams.get('pcName') || 'Windows PC';
      const userName = url.searchParams.get('userName') || 'Користувач';
      const userRole = url.searchParams.get('userRole') || 'staff';
      const osInfo = url.searchParams.get('osInfo') || 'Windows';

      if (code !== String(this.config.pairCode) || this.clients.get(clientId)?.blocked) {
        ws.close(4001, 'Unauthorized');
        return;
      }

      const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      this.sockets.set(clientId, ws);
      this.registerClient({ clientId, pcName, userName, userRole, osInfo, ip });
      ws.send(JSON.stringify({ type: 'welcome', serverVersion: '1.0.0', integrity: this.storeDb.integrity }));

      ws.on('message', raw => {
        try {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'identify') {
            this.registerClient({ clientId, pcName: msg.pcName || pcName, userName: msg.userName || userName, userRole: msg.userRole || userRole, osInfo: msg.osInfo || osInfo, ip });
          }
        } catch {}
      });

      ws.on('close', () => {
        if (this.sockets.get(clientId) === ws) this.sockets.delete(clientId);
        this.markClientOffline(clientId);
      });
    });

    this.portError = null;
    await new Promise((resolve) => {
      const onErr = (err) => {
        if (err && err.code === 'EADDRINUSE') {
          this.portError = {
            code: 'EADDRINUSE',
            port: this.config.port,
            message: `Порт ${this.config.port} уже зайнятий іншою програмою. Оберіть інший порт (напр. ${this.config.port + 1}).`,
          };
        } else {
          this.portError = {
            code: err?.code || 'ERR_LISTEN',
            port: this.config.port,
            message: err?.message || 'Не вдалося запустити сервер',
          };
        }
        resolve();
      };
      this.httpServer.once('error', onErr);
      this.httpServer.listen(this.config.port, '0.0.0.0', () => {
        this.httpServer.removeListener('error', onErr);
        this.httpServer.on('error', (err) => {
          this.portError = { code: err?.code || 'ERR', port: this.config.port, message: err?.message || '' };
          this.onStateChange();
        });
        resolve();
      });
    });
    return this.getDashboardState();
  }

  getDashboardState() {
    const addrs = getNetworkAddresses();
    const backups = this.storeDb ? this.storeDb.listBackups() : { rolling: [], permanent: [] };
    return {
      running: Boolean(this.httpServer?.listening),
      port: this.config.port,
      portError: this.portError,
      pairCode: this.config.pairCode,
      addresses: addrs,
      primaryIp: addrs[0]?.address || '127.0.0.1',
      dataDir: this.dataDir,
      integrity: this.storeDb?.integrity || 'ok',
      config: this.config,
      clients: this.listClients(),
      backups,
      events: this.storeDb ? this.storeDb.readRecentEvents(100) : [],
      version: '1.0.1',
    };
  }

  async stop() {
    if (this.rollingTimer) clearInterval(this.rollingTimer);
    for (const ws of this.sockets.values()) { try { ws.close(); } catch {} }
    this.sockets.clear();
    if (this.wss) await new Promise(r => this.wss.close(() => r()));
    if (this.httpServer) await new Promise(r => this.httpServer.close(() => r()));
    if (this.storeDb) this.storeDb.close();
  }
}

module.exports = { MagazynServerEngine, generatePairCode, getNetworkAddresses };
