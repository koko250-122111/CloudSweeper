/**
 * app/scripts/bench/diskFile.mjs
 * Node 侧 File 兼容 shim（提炼自 app/tools/check_import.mjs），让 importCloud.ts 可在 Node 直跑。
 * 只实现 import/export 路径用到的 slice().arrayBuffer()。
 */
import fs from "node:fs";

export function openDiskFile(path, name = path.split(/[\/]/).pop()) {
  const fd = fs.openSync(path, "r");
  const size = fs.fstatSync(fd).size;
  return {
    name,
    size,
    slice(start, end) {
      const len = Math.max(0, Math.min(end, size) - start);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      return {
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + len),
      };
    },
    close() {
      fs.closeSync(fd);
    },
  };
}
