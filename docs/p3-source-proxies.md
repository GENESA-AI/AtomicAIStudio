# AVEP-P1-P3 — Source Media Proxies

Regenerable, source-bound preview media for the shared interactive
preview. Proxies are **derived data only**: they never enter timeline
EDLs, source identities, backups or final export.

## Contract (`backend/app/domain/proxy.py`, recipe `p3-proxy/v1`)

| Field | Value |
|---|---|
| Codec / container | H.264 (`libopenh264`, bundled FFmpeg) in MP4, `yuv420p`, `+faststart` |
| Profiles | `p540` / `p720` / `p1080` — maximum height; aspect preserved, width rounded even, **never upscaled** |
| Default profile | `p720` (guided); professionals may select/override |
| GOP | fixed ~2 s of source cadence (12–240), `-sc_threshold 0` |
| Stream | `v:0` only; `audio_policy: drop` — preview audio stays on the original source clock |
| Timestamps | `pts-passthrough` (`-fps_mode passthrough`) — proxy frame *i* is source frame *i*; **no CFR conversion** |
| Orientation | `bake-display-rotation`; `color_policy: passthrough` |
| Alpha | `alpha_policy: refuse` — alpha-carrying pixel formats are refused, never silently flattened |
| Fingerprint | `p3-proxy-fp/v1` — sha256 over {profile, codec, encoder, container, pix_fmt, gop, timestamp/orientation/color/alpha/audio policies, stream, target/source dims, source sha/fps, ffmpeg version} |

## Admission — refused rather than silently degraded

- `probe.vfr` true → refused (deterministic index mapping requires CFR)
- alpha pixel format (`_ALPHA_PIX_FMTS`) → refused
- no geometry / `max(w,h) > 8192` → refused
- no duration / `> 4 h` / `> 4h·240f` frames / no frame rate → refused

## Lifecycle & storage

- Governed commands: `asset.proxy.generate {asset_id, profile?, regenerate?}`
  (durable job, `ops.asset.proxy`, `kind="proxy"`); `asset.proxy.delete
  {proxy_id | asset_id}` (synchronous governed commit).
- Generation: temp `*.p3.tmp` output → decode-validated → CAS ingest →
  row `ready`. Partial/corrupt output is never published.
- Rows: `media_proxies` (migration `0033_p3`), project-owned; status
  `generating | ready | failed | stale | missing`. Stale = source
  version/hash moved; missing = CAS blob gone.
- Reuse: identical request dedups to a verified ready row
  (`reused: true`); concurrent generation cannot publish conflicts.
- Quotas: per-project cap 4 GiB (`settings_json.proxy_quota_bytes`
  override), per-job output bound 2 GiB, ≤3 queued+running proxy jobs
  per project, 512 MiB free-space reservation. Eviction frees the least
  recently used rows — never original media (CAS refcounted).
- Restore/duplicate: proxy rows are project-bound and excluded from
  backup payloads (FORMAT_VERSION 9 unchanged) — they regenerate on
  demand; restored projects start with no proxies.

## Player integration (CP2)

- Original | Proxy selector on the shared `PreviewPlayer` (all three
  workspaces mount it); `proxies` panel: per-profile status, generate /
  regenerate / cancel / delete, storage use.
- Selection binds a pooled `VideoFrameSource` to the proxy blob;
  frame indices/windows are identical by contract. Canonical transforms
  always fit **source** probe dims — proxy pixels never move
  anchor/fit/framing.
- Missing/stale/failed selection → refused op (striped placeholder) +
  diagnostic — **no automatic escalation to Original**; explicit
  supported selection required.
- Final export is proxy-independent by construction (EDL pins original
  asset-version shas).

## Acceptance evidence

`docs/p3-evidence/p3run-*` — WebView2 CDP runs: generated 960×540 proxy
from a 1280×720 indexed-frame fixture; decoded-frame identity identical
to the original mapping (in+clip-frame → exact source index), transport
+ original-source audio clock preserved, canonical geometry preserved,
missing/stale refused honestly. Two consecutive runs, 28/28 checks each.
Permanent coverage: `backend/tests/test_p3_proxy.py` (25),
`coordinator.test.ts` / `PreviewPlayer.test.tsx` additions.

## Limitations

- CFR sources only (VFR refused); software `libopenh264` — no hardware
  acceleration claim; preview-bound source limits as above; proxy raster
  is approximate-quality H.264, frame identity is exact.
