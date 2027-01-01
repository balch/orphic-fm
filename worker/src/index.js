// Cloudflare Worker that proxies GitHub Release video assets
// with correct Content-Type and Content-Disposition headers
// so iOS Safari can play them inline. Range requests are passed through
// (206 Partial Content), which Safari needs to play and every player needs to seek.
//
// URL pattern: /<release-tag>/<filename.mp4>
// e.g. /crossing-the-chasm-assets/6-7.mp4

const GITHUB_REPO = "balch/orphic-fm";

const MIME_TYPES = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
};

// GitHub's file store takes "bytes=start-" and "bytes=start-end" only. A "last N bytes" range is
// turned into one of those, and anything else is dropped, which sends the whole file.
async function originRange(range, githubUrl) {
  if (!range) return null;
  if (/^bytes=\d+-\d*$/.test(range)) return range;
  const suffix = range.match(/^bytes=-(\d+)$/);
  if (!suffix) return null;
  const head = await fetch(githubUrl, {
    method: "HEAD",
    headers: { "User-Agent": "orphic-fm-video-proxy" },
    redirect: "follow",
  });
  const size = Number(head.headers.get("Content-Length"));
  const count = Number(suffix[1]);
  return head.ok && size && count ? `bytes=${Math.max(0, size - count)}-` : null;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Health check
    if (path === "/" || path === "/health") {
      return new Response("ok");
    }

    // Extract /<tag>/<filename> from path
    const match = path.match(/^\/([^/]+)\/(.+)$/);
    if (!match) {
      return new Response("Not found. Use /<release-tag>/<filename>", { status: 404 });
    }

    const [, tag, filename] = match;
    const ext = filename.substring(filename.lastIndexOf(".")).toLowerCase();
    const contentType = MIME_TYPES[ext];

    if (!contentType) {
      return new Response("Unsupported file type", { status: 400 });
    }

    const githubUrl = `https://github.com/${GITHUB_REPO}/releases/download/${tag}/${filename}`;

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }

    // Fetch from GitHub, following the redirect to the CDN
    const originHeaders = new Headers({ "User-Agent": "orphic-fm-video-proxy" });
    const range = await originRange(request.headers.get("Range"), githubUrl);
    if (range) {
      originHeaders.set("Range", range);
      const ifRange = request.headers.get("If-Range");
      if (ifRange) originHeaders.set("If-Range", ifRange);
    }
    const originResponse = await fetch(githubUrl, {
      method: request.method,
      headers: originHeaders,
      redirect: "follow",
    });

    // 416 (range past the end) carries the file size, so it goes back to the player as is
    if (!originResponse.ok && originResponse.status !== 416) {
      return new Response("Video not found", { status: originResponse.status });
    }

    // Build response with correct headers for iOS Safari
    const headers = new Headers();
    headers.set("Content-Type", contentType);
    headers.set("Content-Disposition", "inline");
    headers.set("Accept-Ranges", "bytes");
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set(
      "Cache-Control",
      originResponse.ok ? "public, max-age=86400, s-maxage=604800" : "no-store",
    );

    // Preserve the size, range and version of what GitHub sent
    for (const name of ["Content-Length", "Content-Range", "ETag", "Last-Modified"]) {
      const value = originResponse.headers.get(name);
      if (value) headers.set(name, value);
    }

    return new Response(originResponse.body, {
      status: originResponse.status,
      headers,
    });
  },
};
