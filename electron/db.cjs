const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const initSqlJs = require('sql.js');

function hashSecret(secret) {
  const salt = crypto.randomBytes(8).toString('hex');
  const hash = crypto.scryptSync(String(secret), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifySecret(secret, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, orig] = stored.split(':');
  const hash = crypto.scryptSync(String(secret), salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(orig, 'hex'));
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function fsyncWriteAtomic(filePath, buffer) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, buffer, 0, buffer.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

function fsyncAppendLine(filePath, jsonObj) {
  ensureDir(path.dirname(filePath));
  const line = Buffer.from(JSON.stringify(jsonObj) + '\n', 'utf8');
  const fd = fs.openSync(filePath, 'a');
  try {
    fs.writeSync(fd, line, 0, line.length);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function safeAddColumn(db, table, col, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition}`);
}

class SqlJsAdapter {
  constructor(sqlDb, dbPath) {
    this._db = sqlDb;
    this._dbPath = dbPath;
    this._inTx = false;
    this.dirty = false;
  }

  save() {
    const data = this._db.export();
    fsyncWriteAtomic(this._dbPath, Buffer.from(data));
    this.dirty = true;
  }

  exportBuffer() {
    return Buffer.from(this._db.export());
  }

  pragma(str) {
    try {
      const res = this._db.exec(`PRAGMA ${str};`);
      return res?.[0]?.values?.[0]?.[0] ?? 'ok';
    } catch {
      return null;
    }
  }

  exec(sql) {
    this._db.run(sql);
    if (!this._inTx) this.save();
  }

  prepare(sql) {
    const adapter = this;
    return {
      all(...params) {
        const stmt = adapter._db.prepare(sql);
        try {
          if (params.length) stmt.bind(params);
          const rows = [];
          while (stmt.step()) rows.push(stmt.getAsObject());
          return rows;
        } finally {
          stmt.free();
        }
      },
      get(...params) {
        const stmt = adapter._db.prepare(sql);
        try {
          if (params.length) stmt.bind(params);
          return stmt.step() ? stmt.getAsObject() : undefined;
        } finally {
          stmt.free();
        }
      },
      run(...params) {
        const stmt = adapter._db.prepare(sql);
        try {
          if (params.length) stmt.bind(params);
          stmt.step();
        } finally {
          stmt.free();
        }
        const idRes = adapter._db.exec('SELECT last_insert_rowid() as id, changes() as ch;');
        const lastInsertRowid = idRes[0]?.values?.[0]?.[0] ?? 0;
        const changes = idRes[0]?.values?.[0]?.[1] ?? 0;
        if (!adapter._inTx) adapter.save();
        return { lastInsertRowid, changes };
      },
    };
  }

  transaction(fn) {
    const adapter = this;
    return (...args) => {
      adapter._inTx = true;
      adapter._db.exec('BEGIN TRANSACTION;');
      try {
        const result = fn(...args);
        adapter._db.exec('COMMIT;');
        adapter._inTx = false;
        adapter.save();
        return result;
      } catch (e) {
        try { adapter._db.exec('ROLLBACK;'); } catch {}
        adapter._inTx = false;
        throw e;
      }
    };
  }

  close() {
    this.save();
    this._db.close();
  }
}

function createSchema(db) {
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'staff')),
      password_hash TEXT NOT NULL DEFAULT '',
      pin_hash TEXT NOT NULL DEFAULT '',
      avatar_color TEXT NOT NULL DEFAULT '#2563EB',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      user_name TEXT,
      action TEXT NOT NULL,
      entity_type TEXT,
      entity_id TEXT,
      details_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT UNIQUE,
      barcode TEXT,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Загальне',
      cost_price REAL NOT NULL DEFAULT 0,
      sale_price REAL NOT NULL DEFAULT 0,
      stock_qty REAL NOT NULL DEFAULT 0,
      min_stock REAL NOT NULL DEFAULT 5,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'reserved', 'discontinued')),
      unit TEXT NOT NULL DEFAULT 'шт',
      image_data TEXT DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      social_handle TEXT,
      address TEXT,
      notes TEXT,
      total_spent REAL NOT NULL DEFAULT 0,
      last_purchase_at TEXT,
      loyalty_points REAL NOT NULL DEFAULT 0,
      loyalty_discount_pct REAL NOT NULL DEFAULT 0,
      is_vip INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS loyalty_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      order_id INTEGER,
      order_number TEXT,
      type TEXT NOT NULL,
      points REAL NOT NULL DEFAULT 0,
      amount REAL NOT NULL DEFAULT 0,
      description TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      contact_name TEXT,
      phone TEXT,
      email TEXT,
      payment_terms TEXT,
      notes TEXT,
      balance REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT NOT NULL UNIQUE,
      customer_id INTEGER,
      user_id INTEGER,
      status TEXT NOT NULL DEFAULT 'new',
      payment_method TEXT NOT NULL DEFAULT 'cash',
      payment_status TEXT NOT NULL DEFAULT 'paid_full',
      paid_amount REAL NOT NULL DEFAULT 0,
      subtotal REAL NOT NULL DEFAULT 0,
      discount REAL NOT NULL DEFAULT 0,
      loyalty_discount REAL NOT NULL DEFAULT 0,
      loyalty_points_used REAL NOT NULL DEFAULT 0,
      loyalty_points_earned REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      total_cost REAL NOT NULL DEFAULT 0,
      delivery_enabled INTEGER NOT NULL DEFAULT 0,
      delivery_service TEXT DEFAULT '',
      delivery_type TEXT DEFAULT 'branch',
      delivery_tracking TEXT DEFAULT '',
      delivery_address TEXT DEFAULT '',
      notes TEXT,
      stock_deducted INTEGER NOT NULL DEFAULT 0,
      loyalty_recorded INTEGER NOT NULL DEFAULT 0,
      source TEXT DEFAULT 'store',
      recipient_name TEXT DEFAULT '',
      recipient_phone TEXT DEFAULT '',
      payments_json TEXT DEFAULT '[]',
      delivery_cost REAL NOT NULL DEFAULT 0,
      gift_wrap_cost REAL NOT NULL DEFAULT 0,
      customer_name_override TEXT DEFAULT '',
      custom_status_label TEXT DEFAULT '',
      pc_name TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id INTEGER,
      product_name TEXT NOT NULL,
      sku TEXT,
      qty REAL NOT NULL,
      unit_price REAL NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0,
      discount REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER,
      user_id INTEGER,
      doc_number TEXT NOT NULL UNIQUE,
      total REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'received',
      notes TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS purchase_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id INTEGER NOT NULL,
      product_id INTEGER,
      product_name TEXT NOT NULL,
      qty REAL NOT NULL,
      unit_cost REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stocktakes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      user_id INTEGER,
      status TEXT NOT NULL DEFAULT 'in_progress',
      blind_mode INTEGER NOT NULL DEFAULT 0,
      total_expected_qty REAL NOT NULL DEFAULT 0,
      total_actual_qty REAL NOT NULL DEFAULT 0,
      scanner_count INTEGER NOT NULL DEFAULT 0,
      manual_count INTEGER NOT NULL DEFAULT 0,
      closing_comment TEXT,
      started_at TEXT NOT NULL,
      approved_by INTEGER,
      approved_at TEXT
    );
    CREATE TABLE IF NOT EXISTS stocktake_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stocktake_id INTEGER NOT NULL,
      product_id INTEGER,
      sku TEXT,
      barcode TEXT,
      name TEXT NOT NULL,
      category TEXT,
      expected_qty REAL NOT NULL DEFAULT 0,
      actual_qty REAL NOT NULL DEFAULT 0,
      cost_price REAL NOT NULL DEFAULT 0,
      sale_price REAL NOT NULL DEFAULT 0,
      scan_source TEXT NOT NULL DEFAULT 'none',
      is_new_item INTEGER NOT NULL DEFAULT 0,
      was_restored INTEGER NOT NULL DEFAULT 0,
      is_discontinued INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      category TEXT NOT NULL,
      amount REAL NOT NULL,
      description TEXT,
      date TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      type TEXT NOT NULL,
      file_path TEXT,
      file_name TEXT,
      entity_type TEXT,
      entity_id INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  safeAddColumn(db, 'products', 'image_data', "TEXT DEFAULT ''");
  safeAddColumn(db, 'orders', 'source', "TEXT DEFAULT 'store'");
  safeAddColumn(db, 'orders', 'recipient_name', "TEXT DEFAULT ''");
  safeAddColumn(db, 'orders', 'recipient_phone', "TEXT DEFAULT ''");
  safeAddColumn(db, 'orders', 'payments_json', "TEXT DEFAULT '[]'");
  safeAddColumn(db, 'orders', 'delivery_cost', 'REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'orders', 'gift_wrap_cost', 'REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'orders', 'customer_name_override', "TEXT DEFAULT ''");
  safeAddColumn(db, 'orders', 'custom_status_label', "TEXT DEFAULT ''");
  safeAddColumn(db, 'orders', 'pc_name', "TEXT DEFAULT ''");
  safeAddColumn(db, 'order_items', 'discount', 'REAL NOT NULL DEFAULT 0');
}

class ServerDatabase {
  constructor(dataDir, sqlDb, SQL) {
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, 'store_crm.db');
    this.eventsDir = path.join(dataDir, 'events');
    this.rollingDir = path.join(dataDir, 'backups', 'rolling');
    this.permanentDir = path.join(dataDir, 'backups', 'permanent');
    this.attachmentsDir = path.join(dataDir, 'attachments');
    ensureDir(this.eventsDir);
    ensureDir(this.rollingDir);
    ensureDir(this.permanentDir);
    ensureDir(this.attachmentsDir);
    this.SQL = SQL;
    this.db = new SqlJsAdapter(sqlDb, this.dbPath);
    createSchema(this.db);
    this.integrity = this.checkIntegrity();
    this.ensurePermanentDailyBackup();
  }

  static async open(dataDir) {
    ensureDir(dataDir);
    const SQL = await initSqlJs();
    const dbPath = path.join(dataDir, 'store_crm.db');
    let sqlDb;
    if (fs.existsSync(dbPath)) {
      const buf = fs.readFileSync(dbPath);
      sqlDb = new SQL.Database(buf);
    } else {
      sqlDb = new SQL.Database();
    }
    return new ServerDatabase(dataDir, sqlDb, SQL);
  }

  checkIntegrity() {
    const res = this.db.pragma('integrity_check');
    return String(res || 'ok');
  }

  getCurrentEventLogPath() {
    const ym = new Date().toISOString().slice(0, 7);
    return path.join(this.eventsDir, `events_${ym}.jsonl`);
  }

  appendEvent(event) {
    const entry = {
      ts: new Date().toISOString(),
      ...event,
    };
    fsyncAppendLine(this.getCurrentEventLogPath(), entry);
    return entry;
  }

  readRecentEvents(limit = 150) {
    try {
      const files = fs.readdirSync(this.eventsDir).filter(f => f.endsWith('.jsonl')).sort().reverse();
      const lines = [];
      for (const f of files) {
        const raw = fs.readFileSync(path.join(this.eventsDir, f), 'utf8').trim();
        if (!raw) continue;
        const parts = raw.split('\n').reverse();
        for (const p of parts) {
          try { lines.push(JSON.parse(p)); } catch {}
          if (lines.length >= limit) return lines;
        }
      }
      return lines;
    } catch {
      return [];
    }
  }

  logAudit(actor, action, entityType = '', entityId = '', details = {}) {
    try {
      this.db.prepare(
        'INSERT INTO audit_logs (user_id, user_name, action, entity_type, entity_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(actor?.id ?? null, actor?.name ?? 'System', action, entityType, String(entityId), JSON.stringify(details), new Date().toISOString());
    } catch {}
  }

  createBackup(tier = 'rolling', label = '', mirrorDir = '') {
    const targetDir = tier === 'permanent' ? this.permanentDir : this.rollingDir;
    ensureDir(targetDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const safeLabel = label ? `_${label}` : '';
    const fileName = `magazyn_server_${tier}${safeLabel}_${stamp}.db`;
    const dest = path.join(targetDir, fileName);
    const buf = this.db.exportBuffer();
    fsyncWriteAtomic(dest, buf);

    // Mirror permanent/manual backups to external disk/USB/Google Drive if configured
    let mirrored = false;
    if (mirrorDir && (tier === 'permanent' || label === 'manual')) {
      try {
        ensureDir(mirrorDir);
        fsyncWriteAtomic(path.join(mirrorDir, fileName), buf);
        mirrored = true;
      } catch {}
    }

    // Rolling backups keep latest 48; permanent backups are NEVER auto-deleted
    if (tier === 'rolling') {
      const files = fs.readdirSync(this.rollingDir).filter(f => f.endsWith('.db')).sort();
      while (files.length > 48) {
        try { fs.unlinkSync(path.join(this.rollingDir, files.shift())); } catch {}
      }
    }
    this.db.dirty = false;
    return { ok: true, fileName, path: dest, tier, sizeBytes: buf.length, mirrored, createdAt: new Date().toISOString() };
  }

  ensurePermanentDailyBackup(mirrorDir = '') {
    const today = new Date().toISOString().slice(0, 10);
    const existing = fs.readdirSync(this.permanentDir).some(f => f.includes(`daily_${today}`));
    if (!existing) this.createBackup('permanent', `daily_${today}`, mirrorDir);
  }

  listBackups() {
    const scan = (dir, tier) => {
      ensureDir(dir);
      return fs.readdirSync(dir)
        .filter(f => f.endsWith('.db'))
        .map(f => {
          const full = path.join(dir, f);
          const st = fs.statSync(full);
          return { name: f, path: full, tier, sizeBytes: st.size, createdAt: st.mtime.toISOString() };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    };
    return {
      rolling: scan(this.rollingDir, 'rolling'),
      permanent: scan(this.permanentDir, 'permanent'),
    };
  }

  replaceDatabaseBuffer(buf, mirrorDir = '') {
    // Safety backup before replacing
    this.createBackup('permanent', 'pre_sync', mirrorDir);
    const testDb = new this.SQL.Database(buf);
    const res = testDb.exec('PRAGMA integrity_check;');
    const check = res?.[0]?.values?.[0]?.[0] || 'fail';
    if (String(check) !== 'ok') {
      testDb.close();
      throw new Error('Uploaded database failed PRAGMA integrity_check');
    }
    this.db._db.close();
    this.db = new SqlJsAdapter(testDb, this.dbPath);
    createSchema(this.db);
    this.db.save();
    this.integrity = this.checkIntegrity();
    return { ok: true, integrity: this.integrity };
  }

  restoreBackup(fullPath) {
    if (!fs.existsSync(fullPath)) return { ok: false, error: 'not_found' };
    const buf = fs.readFileSync(fullPath);
    return this.replaceDatabaseBuffer(buf);
  }

  close() {
    try { this.db.close(); } catch {}
  }
}

module.exports = { ServerDatabase, hashSecret, verifySecret, ensureDir, fsyncWriteAtomic, fsyncAppendLine };
