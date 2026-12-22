# PulseStream

Investigate latency spikes, HTTP failures and distributed traces in a single browser tab. PulseStream runs on HTML, CSS and vanilla JavaScript with no build step, external packages or backend. Imported data stays in the browser.

## Quick start

[Download the project](https://github.com/khakwanishahzaib007/Astra-web-development/archive/refs/heads/main.zip), extract it and open `index.html` in a current desktop browser. The app starts with 100,000 simulated events and a live stream. Click **Live** to pause.

The sliders button opens **Settings**. From there you can change the ring capacity, generate up to 250,000 events, run the scroll benchmark or save a standalone copy as `PulseStream.html`.

## Investigate an incident

1. Select **Generate 100k** to load a paused snapshot. Use **Live** to add simulated requests. The first session starts live.
2. Click a red diamond to isolate its time bucket, or drag across several bars. Select **Reset zoom** to return to the previous window.
3. Run `level:ERROR service:payment-api latency>250`. Inspect an event to see its waterfall and JSON. The longest downstream span is highlighted.
4. Try `status>=500 AND "timeout"` or `/timeout|retry/i`. Bookmark a useful query. Export the matching rows as JSON or CSV.

**Keyboard.** Press `/` to search, `J` or `K` to move, `Enter` to inspect and `Esc` to close. Scrolling away from the newest events, sorting, inspecting or zooming pauses live traffic. Resuming returns to newest-first order.

## Architecture

```mermaid
flowchart TD
  A["Live simulation, file or paste"] --> B["Normalize and validate"]
  subgraph Engine["Web Worker or cooperative fallback"]
    B --> C["Ring buffer"]
    C --> D["Service and severity indexes"]
    D --> E["Query and sort"]
    E --> F["Time buckets and rolling Z-scores"]
  end
  E -->|Matching slot IDs| G["Virtualized table"]
  F --> H["Timeline and metrics"]
  H -->|Selected interval| E
  G -->|Slot and event ID| I["Trace and payload inspector"]
  C -->|Event and spans| I
```

The worker owns the full records. It sends compact display fields in pages of up to 2,048 rows and transfers an ordered `Int32Array` of matching slots for each query. The UI reads those slots synchronously while scrolling. A serial number distinguishes an event from the next event to reuse its slot.

Each slot belongs to a severity list and a service list. Typed arrays hold previous and next slot numbers. The oldest member of each affected list can be removed in constant time. The planner chooses the shortest mandatory equality list, then evaluates the full predicate. Disjunctions and negations fall back to scanning when no safe prefilter exists.

### Time and space costs

- **Ingest** costs O(B) to decode and normalize B bytes. Appending a bounded record and updating its two indexes cost O(1) on average. Evicting one arrival costs O(1) on average.
- **Filter** costs O(C × P) for C candidate rows and P fixed-cost predicates. In the worst case C equals the retained count N. Text and regex costs depend on the searched strings and pattern. Ordered timestamp results need no comparison sort. Other sorts and exact latency percentiles can cost O(M log M) for M matches.
- **Scroll** costs O(V + 12) for V viewport rows plus overscan. Each row maps to its logical index modulo the pool size. Rows that remain visible keep their nodes. Moving by one row normally rewrites one entering row.
- **Memory** scales with ring capacity, retained payload bytes, projected display fields and result arrays. Reloads temporarily hold the previous and incoming datasets so an invalid import can roll back.

### Detection and metrics

The timeline uses up to 120 equal-width buckets. For each bucket with at least six events, the detector compares mean latency and error fraction with up to 20 preceding eligible buckets. It requires ten baseline observations, applies variance floors to limit false alarms and flags positive Z-scores of 3.5 or higher. A bucket can trigger both tests and counts once. Selecting a marker applies its exact half-open time interval.

Throughput counts matching events per second over the selected interval, with a one-second minimum denominator. It estimates request volume only when each event represents a request. The error rate counts each ERROR, FATAL or HTTP 5xx event once. Nearest-rank percentiles exclude missing latencies. Buffer usage measures the percentage of occupied slots.

## Import and query reference

Drop a UTF-8 JSON object, JSON array, NDJSON file or CSV with a header row. **Import** also accepts pasted records. The parser carries nested JSON, escapes and quoted CSV fields between slices. A successful import replaces the dataset and defaults to all time. A failed import preserves the previous ring.

```json
{
  "timestamp": "2026-10-15T12:01:03.000Z",
  "level": "ERROR",
  "service": "payment-api",
  "status": 504,
  "latency": 412,
  "message": "upstream timeout",
  "traceId": "t-41",
  "method": "POST",
  "path": "/payments",
  "spans": [
    {
      "id": "gateway",
      "service": "api-gateway",
      "offsetMs": 0,
      "durationMs": 412
    },
    {
      "id": "payment",
      "parent": "gateway",
      "service": "payment-api",
      "offsetMs": 8,
      "durationMs": 398
    }
  ]
}
```

Timestamps may be ISO strings or Unix seconds or milliseconds. Missing timestamps use import time. Status and latency may be absent. Provide a `traceId` with a `spans` array, or multiple events sharing that ID with `spanId` and `parentSpanId`. Imported traces show available spans only. Simulated traces expand from the event latency on demand.

Use `:` or `=` for exact text, `message:` for a substring and `>`, `>=`, `<`, `<=` or `!=` for comparisons. Supported fields include `timestamp` in milliseconds, `status`, `latency`, `level`, `service`, `message`, `traceId`, `method` and `path`. Adjacent terms imply AND. Parentheses, OR and NOT work together. Regex mode searches the normalized fields and limits expensive patterns.

JSON export preserves original imported objects. CSV exports normalized columns and prefixes formula-like text for spreadsheet safety. Copy as cURL uses the supplied HTTP URL when available. Relative paths use a reserved `.invalid` host. Review the destination and request body before running any command.

### Operating limits

Choose 50,000, 100,000 or 250,000 slots. Capacity limits apply by arrival order. Each imported record is limited to 262,144 characters, with at most 64 Mi characters of serialized imported data retained. The table previews 360 message characters. Queries use up to 4,096 message characters. Full imported content remains available in JSON.

Worker restrictions trigger a cooperative fallback that yields between batches. Local storage keeps only the theme, capacity, visible columns and saved queries. If storage is unavailable, preferences last for the session. File access, clipboard and downloads may be restricted in embedded viewers. Use the standalone file for all controls.

## Run the engine tests

The application needs only a browser. To run the optional regression suite, use Node.js 20 or newer from the repository root. No package installation is required.

```sh
node --test tests/engine.test.mjs
```

The tests extract the engine directly from `index.html`. They cover indexed and full-scan queries, fallback sorting, trace reconstruction, chunk boundaries, filtered export, failed imports, anomaly windows and ring eviction at 250,000 events.

## Performance and verification

One synthetic snapshot contained 100,000 events. These medians come from ten V8 runs per query after one warm-up, measured with a millisecond clock. The timing includes parsing, matching and bucketing. Sorting, percentile calculation, worker messaging and rendering are measured separately or excluded.

| Query | Candidates | Median scan time |
| --- | ---: | ---: |
| `level:ERROR service:payment-api latency>250` | 2,596 | 2 ms |
| `status>=500 AND "timeout"` | 100,000 | 28 ms |
| `/timeout/i` | 100,000 | 57.5 ms |

Each generated dataset varies. These figures describe one run on one JavaScript runtime.

A simulated 407 px table viewport mounted 24 rows for 100,000 matches. The footer shows the actual number of mounted rows for the current viewport.

**Check the 60 FPS target on your machine.** Generate a paused 100k snapshot and open **Settings → Measure scroll performance**. Keep the tab visible. The five-second sweep reports average animation-frame cadence, the 95th percentile frame interval, intervals over 20 ms and peak mounted rows. Record browser, refresh rate, viewport and power mode with the result. The test measures callback cadence. GPU presentation and a sustained 60 FPS have not been independently verified.
