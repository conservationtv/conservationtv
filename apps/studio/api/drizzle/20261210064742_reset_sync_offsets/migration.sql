-- Capture-time alignment (docs/shows.md, One moment across cameras): OBS's inputs are now paced from capture, so the
-- network skew each stored offset corrected is gone. Every stream's offset in every show is reset to 0, a trim for a
-- microphone's own latency from here on; nothing else about a show's streams changes.
UPDATE "show_stream" SET "sync_offset_ms" = 0 WHERE "sync_offset_ms" <> 0;
