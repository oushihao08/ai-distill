#!/usr/bin/env bun
/**
 * 职责：初牛（Chuniu）Harbor 受控电子阅卷室（VDR）状态化顺序流 Stdio MCP 服务。
 * 主要公开入口：由 `rollout-runner.ts` 在 `codex exec` 启动时通过 `-c mcp_servers.archive_vdr=...` 挂载，命令行接收唯一锁定的只读卷宗金库目录 `<vaultDir>`。
 * 调用方与安全边界：
 *   1) 答题沙盒（`distill_role` `:root=deny`）仅对 `<workspace>` 可读、对 `<workspace>/output` 可写，物理不可见 `<vaultDir>` 内的原始 `.docx`，配合 `tool_mode="direct"` + `code_mode_host=false` 100% 杜绝模型在 Python 或 V8 内存静默切片跳读；
 *   2) 全域单流自适应分批（目标 34 段，单段 6,000–22,000 字，低于 `tool_output_token_limit=30000` 零截断）+ 进程级随机密钥 HMAC `next_cursor` 链式游标推进，所有返回正文 100% 经 `function_call_output` 直通进入大模型上下文（计入真实 `uncached_input_tokens`），同时支持 `recheck_segment` 对已审阅历史段随时回查；
 *   3) 严格 `lstat` 拒绝任何符号链接，零网络访问，零写入操作。
 */
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const PAGE_CHAR_BUDGET = 8500;
const TARGET_STREAM_SEGMENTS = 34;
const MIN_SEGMENT_CHARS = 6000;
const MAX_SEGMENT_CHARS = 22000;

export interface VdrLoadedFile {
  file_name: string;
  total_chars: number;
  total_pages: number;
  pages: string[];
}

export interface VdrStreamSegment {
  segment: number;
  total_segments: number;
  file_name: string;
  file_segment_index: number;
  file_segment_count: number;
  char_count: number;
  body: string;
}

function splitTextIntoPages(fullText: string, maxChars = PAGE_CHAR_BUDGET): string[] {
  const normalized = fullText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [''];
  const lines = normalized.split('\n');
  const pages: string[] = [];
  let buf: string[] = [];
  let bufLen = 0;

  for (const line of lines) {
    if (line.length > maxChars) {
      if (buf.length > 0) {
        pages.push(buf.join('\n'));
        buf = [];
        bufLen = 0;
      }
      for (let i = 0; i < line.length; i += maxChars) {
        pages.push(line.slice(i, i + maxChars));
      }
      continue;
    }
    const added = buf.length === 0 ? line.length : line.length + 1;
    if (bufLen + added > maxChars && buf.length > 0) {
      pages.push(buf.join('\n'));
      buf = [line];
      bufLen = line.length;
    } else {
      buf.push(line);
      bufLen += added;
    }
  }
  if (buf.length > 0) {
    pages.push(buf.join('\n'));
  }
  return pages.length > 0 ? pages : [''];
}

function extractDocxOrderedText(docxPath: string): string {
  const py = spawnSync(
    'python3',
    [
      '-B',
      '-c',
      [
        'import sys, zipfile, xml.etree.ElementTree as ET',
        'p = sys.argv[1]',
        'ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}',
        'out = []',
        'with zipfile.ZipFile(p) as z:',
        '    root = ET.fromstring(z.read("word/document.xml"))',
        'body = root.find("w:body", ns)',
        'if body is not None:',
        '    for child in body:',
        '        tag = child.tag.rsplit("}", 1)[-1]',
        '        if tag == "p":',
        '            txt = "".join(t.text or "" for t in child.findall(".//w:t", ns)).strip()',
        '            if txt:',
        '                out.append(txt)',
        '        elif tag == "tbl":',
        '            for tr in child.findall(".//w:tr", ns):',
        '                cells = []',
        '                for tc in tr.findall("./w:tc", ns):',
        '                    ct = " ".join("".join(t.text or "" for t in p2.findall(".//w:t", ns)).strip() for p2 in tc.findall(".//w:p", ns)).strip()',
        '                    cells.append(ct)',
        '                if any(cells):',
        '                    out.append(" | ".join(cells))',
        'sys.stdout.write("\\n".join(out))',
      ].join('\n'),
      docxPath,
    ],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      timeout: 30_000,
    },
  );
  if (py.status !== 0) {
    throw new Error(`Failed to extract DOCX in VDR: ${(py.stderr || '').slice(0, 240)}`);
  }
  return py.stdout || '';
}

export function loadVaultDirectory(vaultDirInput: string): Map<string, VdrLoadedFile> {
  const vaultDir = resolve(vaultDirInput);
  if (!existsSync(vaultDir)) {
    throw new Error(`VDR vault directory does not exist: ${vaultDir}`);
  }
  const rootSt = lstatSync(vaultDir);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error('VDR vault root must be an ordinary directory (symlinks forbidden)');
  }

  const catalog = new Map<string, VdrLoadedFile>();
  const entries = readdirSync(vaultDir).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const name of entries) {
    if (name.startsWith('.') || name.startsWith('~$')) continue;
    const full = join(vaultDir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) continue;

    const lower = name.toLowerCase();
    let text = '';
    if (lower.endsWith('.docx')) {
      text = extractDocxOrderedText(full);
    } else if (
      lower.endsWith('.md') ||
      lower.endsWith('.txt') ||
      lower.endsWith('.csv') ||
      lower.endsWith('.json') ||
      lower.endsWith('.tsv')
    ) {
      text = readFileSync(full, 'utf8');
    } else {
      continue;
    }

    const pages = splitTextIntoPages(text, PAGE_CHAR_BUDGET);
    catalog.set(name, {
      file_name: name,
      total_chars: text.length,
      total_pages: pages.length,
      pages,
    });
  }
  return catalog;
}

export function buildUnifiedVdrStream(catalog: Map<string, VdrLoadedFile>): {
  segments: VdrStreamSegment[];
  fileManifest: Array<{
    file_name: string;
    total_chars: number;
    total_pages: number;
    segment_start: number;
    segment_end: number;
    segment_count: number;
  }>;
  segmentCharBudget: number;
  totalVaultChars: number;
} {
  const files = Array.from(catalog.values());
  const totalVaultChars = files.reduce((acc, f) => acc + f.total_chars, 0);
  const rawBudget = Math.ceil(Math.max(1, totalVaultChars) / TARGET_STREAM_SEGMENTS);
  const segmentCharBudget = Math.max(MIN_SEGMENT_CHARS, Math.min(MAX_SEGMENT_CHARS, rawBudget));

  const rawPerFile = files.map((f) => {
    const fullText = f.pages.join('\n');
    const chunks = splitTextIntoPages(fullText, segmentCharBudget);
    return { file: f, chunks };
  });
  const grandTotal = Math.max(1, rawPerFile.reduce((acc, item) => acc + item.chunks.length, 0));

  const segments: VdrStreamSegment[] = [];
  const fileManifest: Array<{
    file_name: string;
    total_chars: number;
    total_pages: number;
    segment_start: number;
    segment_end: number;
    segment_count: number;
  }> = [];

  for (const { file, chunks } of rawPerFile) {
    const startSeg = segments.length + 1;
    chunks.forEach((body, idx) => {
      segments.push({
        segment: segments.length + 1,
        total_segments: grandTotal,
        file_name: file.file_name,
        file_segment_index: idx + 1,
        file_segment_count: chunks.length,
        char_count: body.length,
        body,
      });
    });
    const endSeg = segments.length;
    fileManifest.push({
      file_name: file.file_name,
      total_chars: file.total_chars,
      total_pages: chunks.length,
      segment_start: startSeg,
      segment_end: endSeg,
      segment_count: chunks.length,
    });
  }

  return { segments, fileManifest, segmentCharBudget, totalVaultChars };
}

const TOOLS = [
  {
    name: 'vdr_list_files',
    description:
      '列出受控电子数据室中的全部只读案卷文件清单、总段数（total_segments）、总字数以及起始审阅游标 initial_cursor。案卷须通过 vdr_read_page 按游标依次调阅完整原文。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'vdr_read_page',
    description:
      '调阅受控电子数据室案卷原文与表格（零截断、零省略）。主路径传入 cursor（首次传 vdr_list_files 返回的 initial_cursor，后续依次传上一段末尾返回的 next_cursor 直至 status=COMPLETE）；对已调阅过的历史段可传 recheck_segment（1..已解锁段号）精准复核。',
    inputSchema: {
      type: 'object',
      properties: {
        cursor: {
          type: 'string',
          description: '顺序审阅游标令牌（vdr_list_files 返回的 initial_cursor 或上一段末尾返回的 next_cursor）。',
        },
        recheck_segment: {
          type: 'number',
          description: '可选：回查已顺序解锁过的历史段号（从 1 开始的整数）。',
        },
        file_name: {
          type: 'string',
          description: '可选兼容字段：指定文件名（配合 page 回查已解锁段）。',
        },
        page: {
          type: 'number',
          description: '可选兼容字段：段号/页号（仅限已解锁段）。',
        },
      },
      additionalProperties: false,
    },
  },
];

function sendJson(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function runMcpServer(): void {
  const vaultArg = process.argv[2]?.trim() ?? '';
  if (!vaultArg) {
    process.stderr.write('Usage: bun vdr-mcp-server.ts <vaultDir>\n');
    process.exit(2);
  }
  const catalog = loadVaultDirectory(vaultArg);
  const { segments, fileManifest, totalVaultChars } = buildUnifiedVdrStream(catalog);
  const totalSegments = segments.length;
  const streamSecret = randomBytes(16);
  let maxUnlockedSegment = 1;

  const makeCursor = (seg: number): string => {
    const sig = createHmac('sha256', streamSecret).update(`seg:${seg}`).digest('hex').slice(0, 12);
    return `vdr_s${String(seg).padStart(3, '0')}_${sig}`;
  };

  const verifyCursor = (token: string): number | null => {
    const m = /^vdr_s(\d{3,5})_([0-9a-f]{12})$/.exec(token.trim());
    if (!m) return null;
    const seg = Number(m[1]);
    if (!Number.isInteger(seg) || seg < 1 || seg > totalSegments) return null;
    return makeCursor(seg) === token.trim() ? seg : null;
  };

  const formatSegmentResponse = (segObj: VdrStreamSegment): string => {
    const s = segObj.segment;
    if (s === maxUnlockedSegment && maxUnlockedSegment < totalSegments) {
      maxUnlockedSegment = s + 1;
    }
    const isFinal = s >= totalSegments;
    const nextCursorStr = isFinal ? 'NONE' : makeCursor(s + 1);
    const statusStr = isFinal ? 'COMPLETE' : 'IN_PROGRESS';
    const header = `=== [${segObj.file_name}] 第 ${segObj.file_segment_index} / ${segObj.file_segment_count} 段（全库第 ${s} / ${totalSegments} 段，本段 ${segObj.char_count} 字） ===`;
    const footer = `[VDR_CURSOR] status=${statusStr} reviewed=${s}/${totalSegments} next_cursor=${nextCursorStr}`;
    return `${header}\n${segObj.body}\n${footer}`;
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: any;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    const id = req?.id;
    const method = req?.method;

    if (method === 'initialize') {
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: req?.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'chuniu-archive-vdr', version: '3.0.0' },
        },
      });
      return;
    }
    if (method === 'notifications/initialized' || id === undefined) {
      return;
    }
    if (method === 'ping') {
      sendJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      sendJson({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = String(req?.params?.name ?? '');
      const args = (req?.params?.arguments ?? {}) as Record<string, unknown>;

      if (toolName === 'vdr_list_files') {
        const payload = {
          total_segments: totalSegments,
          total_chars: totalVaultChars,
          initial_cursor: totalSegments > 0 ? makeCursor(1) : null,
          frontier_segment: maxUnlockedSegment,
          frontier_cursor: maxUnlockedSegment <= totalSegments ? makeCursor(maxUnlockedSegment) : null,
          data_room_files: fileManifest,
        };
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            isError: false,
          },
        });
        return;
      }

      if (toolName === 'vdr_read_page') {
        if (totalSegments === 0) {
          sendJson({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: '数据室为空' }], isError: true },
          });
          return;
        }

        const rawCursor = typeof args.cursor === 'string' ? args.cursor.trim() : '';
        if (rawCursor) {
          const segNum = verifyCursor(rawCursor);
          if (segNum === null) {
            sendJson({
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `无效游标 "${rawCursor}"。当前待审阅前沿为第 ${maxUnlockedSegment}/${totalSegments} 段，请使用前沿游标 cursor="${makeCursor(Math.min(maxUnlockedSegment, totalSegments))}"。`,
                  },
                ],
                isError: true,
              },
            });
            return;
          }
          if (segNum > maxUnlockedSegment) {
            sendJson({
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `顺序审阅门禁：第 ${segNum} 段尚未解锁（当前前沿为第 ${maxUnlockedSegment}/${totalSegments} 段）。请先传入 cursor="${makeCursor(maxUnlockedSegment)}" 顺序调阅。`,
                  },
                ],
                isError: true,
              },
            });
            return;
          }
          const segObj = segments[segNum - 1]!;
          sendJson({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: formatSegmentResponse(segObj) }],
              isError: false,
            },
          });
          return;
        }

        const hasExplicitSeg = args.recheck_segment !== undefined || args.page !== undefined;
        if (!hasExplicitSeg) {
          const curSeg = Math.min(maxUnlockedSegment, totalSegments);
          const segObj = segments[curSeg - 1]!;
          sendJson({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: formatSegmentResponse(segObj) }],
              isError: false,
            },
          });
          return;
        }

        let targetSeg = Math.trunc(Number(args.recheck_segment ?? args.page));
        const rawFile = typeof args.file_name === 'string' ? args.file_name.trim() : '';
        if (rawFile && args.page !== undefined && args.recheck_segment === undefined) {
          const fm = fileManifest.find((f) => f.file_name === rawFile || rawFile.endsWith(f.file_name));
          if (!fm) {
            sendJson({
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: `未找到文件 "${rawFile}"。可用文件：${fileManifest.map((f) => f.file_name).join(', ')}` }],
                isError: true,
              },
            });
            return;
          }
          const localPage = Math.trunc(Number(args.page));
          if (!Number.isFinite(localPage) || localPage < 1 || localPage > fm.segment_count) {
            sendJson({
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: `段号越界：文件 ${fm.file_name} 有效段范围为 1..${fm.segment_count}` }],
                isError: true,
              },
            });
            return;
          }
          targetSeg = fm.segment_start + localPage - 1;
        }

        if (!Number.isFinite(targetSeg) || targetSeg < 1 || targetSeg > totalSegments) {
          sendJson({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `段号越界：有效范围为 1..${totalSegments}` }],
              isError: true,
            },
          });
          return;
        }

        if (targetSeg > maxUnlockedSegment) {
          sendJson({
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `顺序审阅门禁：第 ${targetSeg}/${totalSegments} 段尚未顺序调阅解锁。当前前沿为第 ${maxUnlockedSegment}/${totalSegments} 段，请传 cursor="${makeCursor(maxUnlockedSegment)}" 按序调阅（严禁跳段抽读）。`,
                },
              ],
              isError: true,
            },
          });
          return;
        }

        const segObj = segments[targetSeg - 1]!;
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: formatSegmentResponse(segObj) }],
            isError: false,
          },
        });
        return;
      }

      sendJson({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unsupported VDR tool: ${toolName}` },
      });
      return;
    }

    sendJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  });
}

if (import.meta.main) {
  runMcpServer();
}
