/**
 * 存储核心（纯 Node 模块，无 Electron 依赖，便于单元测试）
 *
 * 职责：
 *  - createJsonStore: 把「键 → JSON 字符串」映射到 dataDir 下的 <key>.json 文件
 *    （供 preload 覆盖 window.localStorage 使用，实现浏览器数据的本地文件化）
 *  - createFsHandle: 暴露二进制/目录级文件读写（供报表模板等大体积数据落盘）
 *
 * 所有方法均为同步（preload 中需要同步语义以兼容既有 store 的同步调用）。
 */
const fs = require('fs');
const path = require('path');

/** 历史版本目录（放在子目录，不会被 key()/length()/clear() 误当成数据键） */
const HISTORY_DIR_NAME = '_history';
/** 每个键保留的历史份数（防止含图片的选品库把磁盘撑爆） */
const MAX_HISTORY_PER_KEY = 20;

/** 把任意键名收敛为安全文件名（仅保留字母数字与 ._- ） */
function safeKey(key) {
  return String(key).replace(/[^A-Za-z0-9._\-]/g, '_');
}

function jsonPath(dataDir, key) {
  return path.join(dataDir, safeKey(key) + '.json');
}

function historyRoot(dataDir) {
  return path.join(dataDir, HISTORY_DIR_NAME);
}

/** 时间戳：YYYYMMDD-HHMMSS-mmm（字典序即时间序，便于排序清理） */
function stamp() {
  const d = new Date();
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

/**
 * 原子写：先写临时文件并 flush 落盘，再 rename 覆盖正式文件。
 * 写入中断时最多留下 .tmp 垃圾，正式文件保持上一次的完整内容——
 * 彻底杜绝「先 truncate 再写」导致的 0 字节灾难（11-20 选品库事故根因）。
 */
function atomicWrite(p, value, encoding) {
  const tmp = p + '.tmp';
  const opts = { flush: true };
  if (encoding) opts.encoding = encoding;
  try {
    fs.writeFileSync(tmp, value, opts);
  } catch (e) {
    // 极老 Node 不支持 flush 选项时降级；Electron 33 内置 Node 20+ 正常走上面
    if (e && (e.code === 'EINVAL' || /flush/i.test(String(e && e.message)))) {
      fs.writeFileSync(tmp, value, encoding || undefined);
    } else {
      throw e;
    }
  }
  try {
    fs.renameSync(tmp, p); // Node 在 Windows 上以 MOVEFILE_REPLACE_EXISTING 覆盖已存在文件
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* 忽略 */ }
    throw e; // 宁可本次保存失败，也绝不损坏旧文件
  }
}

/** 覆盖前把旧内容快照到 _history/；失败不影响主数据写入 */
function snapshotHistory(dataDir, key, oldValue) {
  if (!oldValue || !oldValue.length) return null; // 空内容（如已损坏的 0 字节文件）不入历史
  try {
    const hd = historyRoot(dataDir);
    fs.mkdirSync(hd, { recursive: true });
    const base = safeKey(key);
    const name = `${base}.${stamp()}.json`;
    const hp = path.join(hd, name);
    if (fs.existsSync(hp)) return null; // 同一毫秒内重复保存不重复留档
    atomicWrite(hp, oldValue, 'utf8');

    // 超出上限时删最旧的（文件名时间戳字典序即时间序）
    const prefix = base + '.';
    const files = fs.readdirSync(hd)
      .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
      .sort();
    for (let i = 0; i < files.length - MAX_HISTORY_PER_KEY; i++) {
      try { fs.unlinkSync(path.join(hd, files[i])); } catch (_) { /* 忽略 */ }
    }
    return name;
  } catch (_) {
    return null; // 历史是安全网，不能反过来阻断正常保存
  }
}

/**
 * 镜像备份：把主数据文件同步一份到 EXE 目录旁的数据备份文件夹。
 * 这是纯增量保险——所有失败都被吞掉，绝不影响主数据保存。
 */
function mirrorSet(mirrorDir, key, value) {
  if (!mirrorDir) return;
  try {
    const p = path.join(mirrorDir, safeKey(key) + '.json');
    let old = null;
    try { old = fs.readFileSync(p, 'utf8'); } catch (_) { /* 首次不存在 */ }
    if (old !== value) atomicWrite(p, value, 'utf8');
  } catch (_) { /* 镜像失败不影响主数据 */ }
}

/** 启动时全量同步：把主目录现有数据补到镜像（覆盖历史遗留、未触发 set 的键） */
function syncAllToMirror(dataDir, mirrorDir) {
  if (!mirrorDir) return;
  try {
    fs.mkdirSync(mirrorDir, { recursive: true });
    for (const f of fs.readdirSync(dataDir)) {
      if (!f.endsWith('.json')) continue;
      const src = path.join(dataDir, f);
      const dst = path.join(mirrorDir, f);
      let a;
      try { a = fs.readFileSync(src, 'utf8'); } catch (_) { continue; }
      let b = null;
      try { b = fs.readFileSync(dst, 'utf8'); } catch (_) { /* 首次不存在 */ }
      if (a !== b) atomicWrite(dst, a, 'utf8');
    }
  } catch (_) { /* 镜像失败不影响主数据 */ }
}

exports.createJsonStore = function createJsonStore(dataDir, mirrorDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  syncAllToMirror(dataDir, mirrorDir);

  return {
    get(key) {
      try {
        const p = jsonPath(dataDir, key);
        if (!fs.existsSync(p)) return null;
        return fs.readFileSync(p, 'utf8');
      } catch (_) {
        return null;
      }
    },
    set(key, value) {
      const p = jsonPath(dataDir, key);
      let old = null;
      try {
        if (fs.existsSync(p)) old = fs.readFileSync(p, 'utf8');
      } catch (_) { old = null; }
      if (old === value) { mirrorSet(mirrorDir, key, value); return; } // 内容未变：主文件不写，但补一次镜像
      if (old && old.length) snapshotHistory(dataDir, key, old);
      atomicWrite(p, value, 'utf8');
      mirrorSet(mirrorDir, key, value); // 镜像同步（失败被吞，不影响主数据）
    },
    /** 列出某键的历史版本（新→旧），供排查/手动恢复 */
    listHistory(key) {
      try {
        const hd = historyRoot(dataDir);
        if (!fs.existsSync(hd)) return [];
        const prefix = safeKey(key) + '.';
        return fs.readdirSync(hd)
          .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
          .sort()
          .reverse()
          .map((f) => {
            const st = fs.statSync(path.join(hd, f));
            return { name: f, size: st.size, mtime: st.mtime.toISOString() };
          });
      } catch (_) {
        return [];
      }
    },
    /** 读取指定历史版本内容；严格校验文件名防路径穿越 */
    readHistory(key, name) {
      try {
        if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+\.\d{8}-\d{6}-\d{3}\.json$/.test(name)) return null;
        if (!name.startsWith(safeKey(key) + '.')) return null;
        return fs.readFileSync(path.join(historyRoot(dataDir), name), 'utf8');
      } catch (_) {
        return null;
      }
    },
    remove(key) {
      try {
        fs.unlinkSync(jsonPath(dataDir, key));
      } catch (_) {
        /* 不存在则忽略 */
      }
      if (mirrorDir) {
        try { fs.unlinkSync(path.join(mirrorDir, safeKey(key) + '.json')); } catch (_) { /* 忽略 */ }
      }
    },
    clear() {
      try {
        for (const f of fs.readdirSync(dataDir)) {
          if (f.endsWith('.json')) {
            try {
              fs.unlinkSync(path.join(dataDir, f));
            } catch (_) {
              /* 忽略单文件失败 */
            }
          }
        }
      } catch (_) {
        /* 目录不可读则忽略 */
      }
      if (mirrorDir) {
        try {
          for (const f of fs.readdirSync(mirrorDir)) {
            if (f.endsWith('.json')) {
              try { fs.unlinkSync(path.join(mirrorDir, f)); } catch (_) { /* 忽略 */ }
            }
          }
        } catch (_) { /* 忽略 */ }
      }
    },
    key(i) {
      try {
        const files = fs.readdirSync(dataDir).filter((f) => f.endsWith('.json'));
        const f = files[i];
        return f ? f.slice(0, -5) : null;
      } catch (_) {
        return null;
      }
    },
    length() {
      try {
        return fs.readdirSync(dataDir).filter((f) => f.endsWith('.json')).length;
      } catch (_) {
        return 0;
      }
    },
  };
};

/**
 * 二进制 / 目录级文件句柄（供报表模板/生成记录落盘）。
 * 所有路径都限制在 dataDir 之内（禁止穿越到外部）。
 */
exports.createFsHandle = function createFsHandle(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });

  function abs(rel) {
    const p = path.join(dataDir, rel);
    const rp = path.resolve(p);
    if (rp !== path.resolve(dataDir) && !rp.startsWith(path.resolve(dataDir) + path.sep)) {
      throw new Error('非法路径: ' + rel);
    }
    return rp;
  }

  return {
    get dataDir() {
      return dataDir;
    },
    readJson(rel) {
      try {
        const p = abs(rel);
        if (!fs.existsSync(p)) return null;
        return JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch (_) {
        return null;
      }
    },
    writeJson(rel, obj) {
      const p = abs(rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(obj), 'utf8');
    },
    /** 返回 ArrayBuffer（渲染进程无 Node Buffer，统一用 ArrayBuffer） */
    readBuffer(rel) {
      try {
        const p = abs(rel);
        if (!fs.existsSync(p)) return null;
        const buf = fs.readFileSync(p);
        // ArrayBuffer.prototype.slice 返回独立拷贝，避免与 buf 内部缓冲耦合
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      } catch (_) {
        return null;
      }
    },
    /** 入参为 ArrayBuffer，返回是否写入成功 */
    writeBuffer(rel, arrayBuffer) {
      try {
        const p = abs(rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const buf = Buffer.from(new Uint8Array(arrayBuffer));
        fs.writeFileSync(p, buf);
        return true;
      } catch (_) {
        return false;
      }
    },
    remove(rel) {
      try {
        fs.unlinkSync(abs(rel));
      } catch (_) {
        /* 忽略 */
      }
    },
    exists(rel) {
      try {
        return fs.existsSync(abs(rel));
      } catch (_) {
        return false;
      }
    },
    ensureDir(rel) {
      try {
        fs.mkdirSync(abs(rel), { recursive: true });
      } catch (_) {
        /* 忽略 */
      }
    },
    listDir(rel) {
      try {
        return fs.readdirSync(abs(rel));
      } catch (_) {
        return [];
      }
    },
  };
};
