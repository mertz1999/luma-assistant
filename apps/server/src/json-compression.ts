import compression from "compression";

// Compress finite JSON responses only. Live SSE, terminal streams, and downloads
// must keep their existing flush/backpressure behavior.
export const jsonCompression = () => compression({
  threshold: 1024,
  level: 4,
  filter: (req, res) => /^application\/json\b/i.test(String(res.getHeader("Content-Type") || ""))
    && compression.filter(req, res),
});
