import { statfs } from "node:fs/promises";
import { dirname, parse, resolve } from "node:path";
import { connection } from "next/server";

const headers = { "Cache-Control": "no-store" };

export async function GET() {
  await connection();
  const directory = resolve(process.env.RCLONE_DOWNLOAD_DIR?.trim() || "downloads");
  const drive = /^[A-Za-z]:/.exec(parse(directory).root)?.[0].toUpperCase() ?? null;

  for (let path = directory; ; path = dirname(path)) {
    try {
      const { bavail, bsize } = await statfs(path);
      return Response.json({ drive, freeBytes: bavail * bsize }, { headers });
    } catch (error) {
      // The downloader may not have created the directory yet. Never fall back to another volume.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path === dirname(path)) {
        return Response.json({ drive, freeBytes: null }, { status: 503, headers });
      }
    }
  }
}
