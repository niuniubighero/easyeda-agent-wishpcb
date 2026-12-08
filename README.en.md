# easyeda-agent-wishpcb

[中文](README.md) · **English**

**Make an AI treat "does it fit, does it plug in, does the lid close" as hard requirements too.**

ERC and DRC catch electrical mistakes. They don't catch the other half of what makes a board buildable:
a button too small for a fingertip, a USB port with no room for the cable, a card socket fighting another
part for the same square centimetre, an enclosure that won't close. Those usually surface only after layout
is done — and by then the fix is a full board respin.

This kit catches them earlier: it pins the requirements down first, freezes the dimensions of the critical
parts, has scripts check for interference rule by rule, and finally hands the result to a reviewer that
knows nothing about the earlier conversation. It only looks at what you deliver, so it can't talk itself
into agreeing with you.

Four skills, six stages, one command to install into any agent that reads `SKILL.md`.
The current implementation targets EasyEDA Pro / JLC EDA.

> The `wish` in the name is the entry point: you say what kind of board you want.
> The `gate` is the guarantee: anything vague, unmeasured, or that physically won't fit does not get through.

**So what does it actually do for "wishing for a board"?**

You bring one sentence — how big, which connectors, who uses it, where it sits. Everything after that turns
the sentence into a board that can really be fabricated: S1 asks out what you left unsaid, S2 picks the
critical parts and locks their dimensions, S3 only then allows drawing, S4 checks interference rule by rule,
S5 hands the result to a reviewer who knows none of the backstory, S6 prints a 1:1 paper mock-up to hold
against the real parts. If a stage does not pass, the next one does not start — you never get dragged into
a dead end by "let's just start drawing".

Sourcing needs real facts: part numbers, price breaks, stock, datasheets, alternatives. Those come from the
LCSC MCP, which is why it is a required part of assembly rather than an optional plugin; `lcsc.js mcp-register`
can also write it straight into the client config you already use (backup first, rollback on failure, and the
key can be nothing more than an environment-variable reference). Without real prices and stock, sourcing is
just guessing.

<img src="docs/pipeline.en.svg" alt="Six-stage pipeline: S1 requirements → S2 component freeze → S3 schematic and layout → S4 mechanical gate → S5 delivery review → S6 paper fit and fabrication" width="100%">

---

## What this adds

Official skills make an agent **able to work**. This stack makes the work **reviewable**. They do not overlap.

| Concern | Official EasyEDA skills | This stack |
|---|---|---|
| Driving EDA Pro, reading/writing schematic, PCB, routing | ✅ | ❌ reuses the official detector, no second path guesser |
| ERC / DRC / netlist diff / fabrication export | ✅ native | ❌ no duplicate verdicts |
| Whether the schematic is drawn correctly | ✅ `easyeda-schematic-review` | ❌ |
| **Non-electrical requirement capture and component freeze** | not addressed structurally | ✅ S1 / S2 |
| **Mechanical gate** (Z-stack, sides, mating envelope, board-edge connector, board thickness) | not addressed structurally | ✅ S4 · M001–M012 |
| **Cross-deliverable consistency, review without inherited context** | not addressed structurally | ✅ S5 · R001–R016 |
| **Stage gates and handoff contract** | ❌ | ✅ F001–F016 |
| A verdict of "ready to fabricate" | never given | never given (S6 is human sign-off) |

Dependencies point one way: the official skills are a hard prerequisite for S3, and this stack is
**zero-intrusion** on them — it reads their output, never patches, forks, or overwrites.

## The four skills

| Skill | Stage | Job | Entry point |
|---|---|---|---|
| `pcb-requirements` | S1 / S2 | Capture non-electrical requirements, select parts, freeze critical dimensions | `req.js` · `select.js` · `fetch-price.js` |
| `pcb-layout-rules` | S4 | Height limits, sides, mating envelope, board-edge connectors, keep-outs, board thickness, assembly order | `mech.js` · M001–M012 |
| `pcb-design-review` | S5 | Cross-deliverable consistency, version drift, stale docs, review-figure labelling | `review.js` · R001–R016 |
| `pcb-flow` | orchestration | Stage detection, handoff completeness, time-order inversion, skipped stages | `flow.js` · F001–F016 |

`pcb-flow` is a **thin orchestration layer with zero domain rules**: every verdict is a `spawnSync`
call to an upstream script, read back via exit code. Copying the criteria in guarantees drift, and
when two layers disagree you have no way to tell which one to trust.

Per-stage entry conditions, exit criteria, and human checkpoints live in
[`pcb-flow/references/handoff-contract.md`](pcb-flow/references/handoff-contract.md).

---

## Quick start

### One sentence to any agent

Send this to Claude Code / WorkBuddy / Codex / Cursor / Cline / Trae — it clones, installs, verifies by itself:

```
Read https://gcore.jsdelivr.net/gh/niuniubighero/easyeda-agent-wishpcb@v0.4.2/AGENT.md
and follow it to install this PCB skill stack into your skills directory and verify it.
```

If the CDN is unreachable, try the raw URL (both are worth a retry — the CDN and raw endpoints are
intermittently blocked in some networks):

```
Read https://raw.githubusercontent.com/niuniubighero/easyeda-agent-wishpcb/main/AGENT.md
and follow it to install this PCB skill stack into your skills directory and verify it.
```

The CDN link uses a tag, not `@main`: jsdelivr caches branch references, so a fresh push can still
serve the old file.

`AGENT.md` is a self-contained entry point: detect installed agents → check EDA Pro → fetch official
skills → install this stack → run regression → report. It does not stop to ask what is already written down.

### One command

```bash
git clone https://github.com/niuniubighero/easyeda-agent-wishpcb.git && cd easyeda-agent-wishpcb
node tools/bootstrap.js                          # assemble; fills gaps, never overwrites
node tools/bootstrap.js --lcsc-key <your key>    # same, plus LCSC skill credentials
node tools/bootstrap.js --check                  # inspect only, writes nothing
node tools/bootstrap.js --dry-run                # say what it would do
```

| Step | What happens | On failure |
|---|---|---|
| Detect | Installed agents and their directories, Node ≥ 18, git, platform | Zero detected → error plus the candidate list; never guesses a path |
| Client | Runs the official `easyeda-cli` detector, requires EDA Pro ≥ `4.1.70` | Tells you to install the client; **never downloads it for you** |
| Official skills | `git clone` into the primary target, then copy to the rest | Retries 3× on transient network; switches TLS backend to openssl |
| This stack | Installs 4 skills, runs 110 domain cases + 35 assembler cases | Red if any test fails; a partial pass is not "installed" |
| LCSC skill | Downloads the official zip → unpacks into every target → writes credentials → `tools/list` self-check | Prints manual steps and goes red (S2 then has no real prices) |

Only this stack, leaving official skills alone: `node tools/install.js [--check | --force | --target …]`

### Where it installs

`SKILL.md` is an open convention; the same directory works in any agent's skills root. The installer
**probes for evidence** (writes only where a config root already exists) and hard-codes no single host.

| Agent | User level | Project level |
|---|---|---|
| WorkBuddy | `~/.workbuddy/skills` | `<repo>/.workbuddy/skills` |
| Claude Code | `~/.claude/skills` | `<repo>/.claude/skills` |
| Codex CLI | `~/.codex/skills` | `<repo>/.codex/skills` |
| Cursor | `~/.cursor/skills` (also reads `.claude` / `.codex` / `.agents`) | `<repo>/.cursor/skills` |
| Generic `.agents` root | `~/.agents/skills` | `<repo>/.agents/skills` |
| 10 more (Gemini / OpenCode / OpenClaw / Cline / Roo / Windsurf / Trae / Kiro / Continue / Goose) | `~/.<name>/skills`, written only if detected | mostly `<repo>/.<name>/skills` |

```bash
node tools/install.js --list-targets             # see what was detected
node tools/install.js --target claude,workbuddy  # just these two
node tools/install.js --scope project --root .   # into this repo
PCB_SKILLS_DIR=/opt/skills node tools/install.js # write exactly here, ignore everything else
```

Precedence is `PCB_SKILLS_DIR` → `--target` → auto-detect, and **an explicit choice never silently
falls back** — otherwise "I thought it was installed there" stays invisible forever.

The four skills locate each other by **sibling directory** (`mech.js` looks for `../easyeda-eprj3`),
so any skills root works. Verified at 110 green cases in both `~/.claude/skills` and `~/.codex/skills`.

---

## Dependencies

### easyeda-eprj3 (required)

Schematic and layout for S3. `mech.js` and `req.js` `require` its `scripts/lib/drc.js`, `eprj3.js`,
`intake.js` directly. Without it the mechanical gate and the electrical-package reuse stop working.
`bootstrap.js` installs it.

### LCSC skill + MCP (required, installed by the assembler)

The only source of truth for S2: part search, price tiers, stock status, parameter tables, datasheets,
alternatives, lead time. Step 7 of `bootstrap.js` installs it; a failure goes red — without real prices
component selection is guesswork, and that is not a "degraded but usable" state.

```bash
node tools/bootstrap.js --lcsc-key <your key>   # skill + credentials + connectivity check in one command
LCSC_KEY_FILE=~/.lcsc_key node tools/bootstrap.js   # if the key is already a file, keep it out of argv
```

| Item | Value |
|---|---|
| Skill package | `https://agent.szlcsc.com/skills/lcsc-agent.zip` (instruction-only, loadable by any `SKILL.md` reader) |
| MCP | `https://agent.szlcsc.com/mcp` · streamable-http · `Authorization: Bearer <key>` |
| Credential file | `<skill>/.credentials/lcsc_apikey`, mode 600, matching the vendor's spec |
| Get a key | https://www.szlcsc.com/lc_agent.html — generated from your own LCSC account |
| Self-check | `initialize → notifications/initialized → tools/list`, verifying all 13 tools; **read-only** |

It is LCSC's own remote MCP and is **tied to no host**: WorkBuddy, Claude Code, Cursor, Codex all use
the same config. With `--scope project` only the skill is installed, never the credentials — that
directory gets committed or shared.

The other three skills reference MCP **nowhere**; only `fetch-price.js` touches the network.

<details>
<summary>Per-client MCP config</summary>

**WorkBuddy** — search "立创商城" in the connector marketplace, paste the key.

**Claude Code**
```bash
claude mcp add --transport http lcsc https://agent.szlcsc.com/mcp \
  --header "Authorization: Bearer $LCSC_API_KEY"
```

**Cursor** (`~/.cursor/mcp.json`)
```json
{ "mcpServers": { "lcsc": {
  "url": "https://agent.szlcsc.com/mcp",
  "headers": { "Authorization": "Bearer ${env:LCSC_API_KEY}" } } } }
```

**Codex CLI** (`~/.codex/config.toml`)
```toml
[mcp_servers.lcsc]
url = "https://agent.szlcsc.com/mcp"
bearer_token_env_var = "LCSC_API_KEY"
```

Any MCP client works: streamable-http plus `Authorization: Bearer`. No private protocol.
</details>

**Rather not copy-paste? Let it write the client config for you**

```bash
node tools/lcsc.js mcp-list                 # read-only: who already has lcsc registered (never prints the key)
node tools/lcsc.js mcp-register --dry-run   # says what it would do, writes nothing
node tools/lcsc.js mcp-register             # for real: backup first, verify after, roll back on failure
node tools/lcsc.js mcp-register --key-mode env   # key never lands in the config, only an env reference
node tools/bootstrap.js --register-mcp      # do it as part of assembly
```

Editing someone else's config file can break their setup, so the rules are hard-coded in
`tools/mcp-register.js`:

| Rule | Behaviour |
|---|---|
| Only touch files that already exist | No config file, no write — creating one for a client that was never initialised just leaves junk |
| Back up first | `<config>.bak-<timestamp>`, path printed; undo = copy it back |
| Verify after writing, roll back on failure | Re-parses what it wrote; on failure restores the backup and reports it |
| Idempotent | Equivalent entry already there → not a single byte changes, not even a backup |
| Never overwrite your entry | Existing `lcsc` with different content → conflict reported and skipped; `--force` to override |
| No credential leaks | Neither terminal output nor `--json` contains the key, and neither echoes **other** servers' credentials |
| TOML is append-only | For Codex's `config.toml` it appends one table header and verifies the original bytes are untouched — no parse-and-rewrite |
| Unverified formats are left alone | Gemini CLI / Windsurf configs are skipped unless you pass `--include-unverified` |

Key sources are the same as for price fetching: `LCSC_API_KEY` → `LCSC_KEY_FILE` →
`--roots <skills root with lcsc-agent installed>`. To **keep the key off disk** use `--key-mode env`:
Cursor gets `${env:LCSC_API_KEY}`, Codex gets `bearer_token_env_var`, and the key never enters the file.
Clients whose env syntax has not been verified are skipped outright — it will **not** silently fall back
to writing the key. Use `--placeholder` if you just want the slot reserved.

A newly added MCP usually needs manual trust or a restart in the client (in WorkBuddy: click "Trust"
in the custom connectors entry).

**Two ways to fetch prices from a script**

```bash
# A: no credentials — the agent calls MCP, saves the raw response, feeds it to the script
node $S/fetch-price.js --lock selection.lock.json --from-json raw.json --ref J1

# B: the script speaks MCP itself — give it one explicit credential source
LCSC_API_KEY=xxx node $S/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live
LCSC_KEY_FILE=~/.claude/skills/lcsc-agent/.credentials/lcsc_apikey \
  node $S/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live
```

Credentials have exactly two **explicit** sources: an environment variable, or the single file named
by `LCSC_KEY_FILE`. The script never scans directories for credential files — a tool that hunts around
for stored secrets is indistinguishable from something stealing them.

Inside WorkBuddy the key is host-managed and invisible to child processes, so route A applies. Under
any other agent you have the key, so route B works. Pass the **raw key**, no `Bearer ` prefix (the
script adds it). Route B is verified against the live endpoint:

```
J1 ← C2906290
  price ← ¥0.2641 / MOQ 5 / 充足 / 1 档
  brand ← SHOU HAN(首韩)
  数据表 2 项，Datasheet 已记录
```

<sub>The terminal output above is verbatim and in Chinese — the scripts print in the project's native
language. Field values are not translated: `充足` is LCSC's own stock status string.</sub>

---

## Boundaries

| A machine can decide | Structurally impossible |
|---|---|
| Whether non-electrical requirements are complete, board outline exceeded, height limits in conflict | **3D geometry**: real courtyards, 3D collisions, enclosure fit — needs drawings or STEP |
| Whether frozen dimensions match, board thickness matches the edge-mount part | **Auto-routing and copper pour**: stackup config is missing; signal routing is manual work |
| Pad-to-edge clearance, Z-stack, side violations, occupied mating envelope, board-edge lip | **Electrical quality**: impedance, SI/PI, EMC, return path, real client DRC |
| BOM vs design vs PCB: refdes, part number, side, coordinates | **Full price tiers and stock counts**: the official MCP is server-side trimmed to one tier and a status word |
| Multiple copies of the same deliverable drifting, stale docs, misplaced review labels | **"Ready to fabricate"**: S6 is human, no script gives it |
| Skipped stages, time-order inversion, moving on with an upstream failure | **Replacing a 1:1 paper fit**: the only check independent of the implementer |

---

## Hard rules

| Rule | Cost of breaking it |
|---|---|
| No component selection until required fields are complete | `req.js check` exits 1, full stop — there is no "start anyway" |
| No freeze / layout / delivery with open blockers | Gates stop working; rework starts at layout |
| Never guess a dimension | Mark it "not obtained" and go get the drawing or STEP |
| Never relax a constraint to pass a gate | Enlarging `max_size_mm` to silence M001 is self-deception |
| Single-side reflow means no back-side parts; mating parts forbid both sides under them | Assembly order deadlocks |
| A board-edge connector means the **board slides into the connector slot** | Not "cut a notch in the board edge" — the notch gets blocked by board thickness |
| Never skip pad pitch on interface parts | Exactly how the cable failed to plug in |
| The reviewer must have no inherited context | Reviewing your own work is fake green |
| Gates never go online | Otherwise "frozen" degrades to "the network was up at that moment" |
| Never present one price tier as a tier table, never invent stock counts | The official MCP is trimmed server-side; you cannot make the numbers up |

---

## Known traps

| Trap | Detail |
|---|---|
| `design.json` `board` is in **mil** | A real project is 1770×1496. Read it as mm and R008 reports "1.016×0.762mm" |
| Document order in synthetic `.epcb2` | All `COMPONENT`/`ATTR` records must sit in the PCB document before any `FOOTPRINT` document opens; otherwise only one footprint parses and the test asserts on nothing |
| `lceda-pro --owner` cannot be piped to `head` | It kills the bridge; redirect to a file |
| `search_components` default ranking is poor | The top three hits for "LDO 3.3V" may be MOSFETs — pull a large page and filter locally |
| EDA libraries contain fake `C99` codes | ~60% hit rate when searching "按键"; community parts cannot be ordered — filter `^C99` |
| `searchByProperties` main path returns 404 | On client 4.1.126 multi-attribute filtering is unavailable |

---

## Layout

```
easyeda-agent-wishpcb/
├── pcb-requirements/       S1 requirements + S2 selection (scripts/ · references/ · tests/)
├── pcb-layout-rules/       S4 mechanical gate · mech.js (M001–M012)
├── pcb-design-review/      S5 delivery review · review.js (R001–R016, read-only)
├── pcb-flow/               orchestration · flow.js (F001–F016) + unified test entry tests/all.js
├── tools/                  targets.js detection · install.js this stack
│                           bootstrap.js assembler · lcsc.js LCSC install/self-check · zip.js unpacker
│                           mcp-register.js writes the LCSC MCP into client configs (backup / verify / rollback)
├── docs/                   pipeline.en.svg (this file) · pipeline.svg (中文) · skill-stack.html
├── examples/               one-shot-prompt.md: assemble → wish for a board → when stuck
└── 参考/                    early research notes (cli vs kicad mcp, lcsc sourcing)
```

Regression:

```bash
node pcb-flow/tests/all.js        # all 110 cases, ~20 s
node pcb-flow/tests/all.js mech   # one suite: req | mech | review | flow
node tools/tests/run.js            # 35 assembler cases (incl. MCP registration backup / rollback)
```

Everything runs on synthetic fixtures in the system temp directory, cleaned up afterwards, and **never
reads or writes a real project**. Non-zero exit on failure.

---

## Version

Current `0.4.2`. See [CHANGELOG.md](CHANGELOG.md). License [MIT](LICENSE).
