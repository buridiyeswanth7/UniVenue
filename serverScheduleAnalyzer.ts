import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { GoogleGenAI } from '@google/genai';
import type { PersonalScheduleType, Venue } from './src/types/campus.ts';

const execFileAsync = promisify(execFile);

export interface AnalyzedScheduleSuggestion {
  title: string;
  type: PersonalScheduleType;
  date: string;
  startTime: string;
  endTime: string;
  venueId?: string;
  venueName: string;
  venueCode?: string;
  blockName: string;
  placeLabel: string;
  matchReason: string;
  confidence: 'high' | 'medium' | 'suggested';
}

export interface AnalyzeScheduleResponse {
  ok: boolean;
  engine: 'gemini' | 'local';
  fileName: string;
  extractedTextPreview: string;
  needsManualText: boolean;
  message: string;
  suggestions: AnalyzedScheduleSuggestion[];
}

function normalizeText(raw: string): string {
  return raw
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)));
}

/**
 * Minimal ZIP reader using Node's built-in zlib (supports .docx, .xlsx, .pptx).
 */
function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65558); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return entries;

  const cdCount = buffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < cdCount && cdOffset + 46 <= buffer.length; i++) {
    if (buffer.readUInt32LE(cdOffset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(cdOffset + 10);
    const compSize = buffer.readUInt32LE(cdOffset + 20);
    const nameLen = buffer.readUInt16LE(cdOffset + 28);
    const extraLen = buffer.readUInt16LE(cdOffset + 30);
    const commentLen = buffer.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buffer.readUInt32LE(cdOffset + 42);
    const name = buffer.toString('utf8', cdOffset + 46, cdOffset + 46 + nameLen);
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buffer.length) continue;
    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compData = buffer.subarray(dataStart, dataStart + compSize);

    try {
      if (method === 0) {
        entries.set(name, compData);
      } else if (method === 8) {
        entries.set(name, zlib.inflateRawSync(compData));
      }
    } catch {
      // Skip corrupted entries
    }
  }
  return entries;
}

function extractTextFromDocx(buffer: Buffer): string {
  const entries = readZipEntries(buffer);
  const xmlBuf = entries.get('word/document.xml');
  if (!xmlBuf) return '';
  const xml = xmlBuf.toString('utf8');
  return decodeXmlEntities(
    xml
      .replace(/<\/w:p>/g, '\n')
      .replace(/<\/w:tr>/g, '\n')
      .replace(/<\/w:tc>/g, ' | ')
      .replace(/<[^>]+>/g, ' ')
  );
}

function extractTextFromXlsx(buffer: Buffer): string {
  const entries = readZipEntries(buffer);
  const sharedBuf = entries.get('xl/sharedStrings.xml');
  const sharedStrings: string[] = [];
  if (sharedBuf) {
    const xml = sharedBuf.toString('utf8');
    const siMatches = xml.match(/<si[\s\S]*?<\/si>/g) ?? [];
    for (const si of siMatches) {
      const texts = si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) ?? [];
      sharedStrings.push(decodeXmlEntities(texts.map((t) => t.replace(/<[^>]+>/g, '')).join('')));
    }
  }

  const lines: string[] = [];
  const sheetNames = Array.from(entries.keys())
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort();
  for (const sheetName of sheetNames) {
    const sheetXml = entries.get(sheetName)?.toString('utf8') ?? '';
    const rows = sheetXml.match(/<row[\s\S]*?<\/row>/g) ?? [];
    for (const row of rows) {
      const cells = row.match(/<c\b[\s\S]*?<\/c>/g) ?? [];
      const rowVals: string[] = [];
      for (const cell of cells) {
        const typeMatch = cell.match(/\bt="([^"]+)"/);
        const valMatch = cell.match(/<v>([\s\S]*?)<\/v>/);
        const inlineMatch = cell.match(/<t[^>]*>([\s\S]*?)<\/t>/);
        if (typeMatch?.[1] === 's' && valMatch) {
          const idx = Number(valMatch[1]);
          if (sharedStrings[idx]) rowVals.push(sharedStrings[idx].trim());
        } else if (inlineMatch) {
          rowVals.push(decodeXmlEntities(inlineMatch[1]).trim());
        } else if (valMatch) {
          rowVals.push(decodeXmlEntities(valMatch[1]).trim());
        }
      }
      if (rowVals.length > 0) lines.push(rowVals.join(' | '));
    }
  }
  return lines.join('\n');
}

function extractTextFromPptx(buffer: Buffer): string {
  const entries = readZipEntries(buffer);
  const slideNames = Array.from(entries.keys())
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort();
  const lines: string[] = [];
  for (const name of slideNames) {
    const xml = entries.get(name)?.toString('utf8') ?? '';
    const text = decodeXmlEntities(
      xml
        .replace(/<\/a:p>/g, '\n')
        .replace(/<[^>]+>/g, ' ')
    );
    if (text.trim()) lines.push(text.trim());
  }
  return lines.join('\n');
}

function decodePdfLiteralString(s: string): string {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\');
}

function extractPdfStringsFromChunk(chunk: string): string[] {
  const out: string[] = [];
  const tjMatches = chunk.match(/\((?:\\.|[^\\()])*\)\s*Tj/g) ?? [];
  for (const m of tjMatches) {
    const inner = m.match(/^\(([\s\S]*)\)\s*Tj$/);
    if (inner?.[1]) out.push(decodePdfLiteralString(inner[1]));
  }
  const arrayMatches = chunk.match(/\[(?:\\.|[^\[\]])*\]\s*TJ/g) ?? [];
  for (const m of arrayMatches) {
    const parts = m.match(/\((?:\\.|[^\\()])*\)/g) ?? [];
    const line = parts.map((p) => decodePdfLiteralString(p.slice(1, -1))).join('');
    if (line.trim()) out.push(line);
  }
  return out;
}

function extractTextFromPdf(buffer: Buffer): string {
  const rawLatin = buffer.toString('latin1');
  const pieces: string[] = [...extractPdfStringsFromChunk(rawLatin)];

  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(rawLatin)) !== null) {
    const streamBytes = Buffer.from(match[1], 'latin1');
    try {
      const inflated = zlib.inflateSync(streamBytes).toString('latin1');
      pieces.push(...extractPdfStringsFromChunk(inflated));
    } catch {
      // Non-FlateDecode or binary image stream — skip safely
    }
  }
  return pieces.join('\n');
}

function getImageExtension(fileName: string, mimeType: string): string {
  const ext = path.extname(fileName).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.bmp', '.webp', '.gif', '.tif', '.tiff'].includes(ext)) {
    return ext;
  }
  if (mimeType.includes('png')) return '.png';
  if (mimeType.includes('webp')) return '.webp';
  if (mimeType.includes('bmp')) return '.bmp';
  return '.jpg';
}

async function extractTextFromImageWindowsOcr(
  fileName: string,
  mimeType: string,
  dataBase64: string
): Promise<string> {
  if (process.platform !== 'win32' || !dataBase64) return '';
  const isImage =
    mimeType.startsWith('image/') ||
    /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i.test(fileName);
  if (!isImage) return '';

  const token = crypto.randomBytes(8).toString('hex');
  const tmpImgPath = path.join(os.tmpdir(), `univenue_ocr_${token}${getImageExtension(fileName, mimeType)}`);

  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '$imgPath = $env:UV_OCR_PATH',
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq \'AsTask\' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\' })[0]',
    'function Await($WinRtTask, $ResultType) {',
    '  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)',
    '  $netTask = $asTask.Invoke($null, @($WinRtTask))',
    '  $netTask.Wait(-1) | Out-Null',
    '  $netTask.Result',
    '}',
    '[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null',
    '$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])',
    '$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
    'try {',
    '  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
    '  $sb = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
    '  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
    '  if (-not $engine) { return }',
    '  $ocr = Await ($engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])',
    '  $words = @()',
    '  foreach ($line in $ocr.Lines) {',
    '    foreach ($w in $line.Words) {',
    '      $words += [pscustomobject]@{ T = $w.Text; X = [math]::Round($w.BoundingRect.X); Y = [math]::Round($w.BoundingRect.Y); H = [math]::Round($w.BoundingRect.Height) }',
    '    }',
    '  }',
    '  $words = $words | Sort-Object Y, X',
    '  $rows = @()',
    '  foreach ($w in $words) {',
    '    $hit = $null',
    '    foreach ($r in $rows) {',
    '      $tol = [math]::Max(10, $r.H * 0.65)',
    '      if ([math]::Abs($r.Y - $w.Y) -le $tol) { $hit = $r; break }',
    '    }',
    '    if ($hit) { $hit.Items += $w } else { $rows += [pscustomobject]@{ Y = $w.Y; H = $w.H; Items = @($w) } }',
    '  }',
    '  foreach ($r in $rows) {',
    '    (($r.Items | Sort-Object X | ForEach-Object { $_.T }) -join " ")',
    '  }',
    '} finally {',
    '  $stream.Dispose()',
    '}',
  ].join('\n');

  try {
    fs.writeFileSync(tmpImgPath, Buffer.from(dataBase64, 'base64'));
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        env: { ...process.env, UV_OCR_PATH: tmpImgPath },
        timeout: 20_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      }
    );
    return normalizeText(stdout || '').replace(/\bAl(?=\s+(?:Lab|ML|DS|Seminar|Workshop|Talk|Class|Period|Course|Project)\b)/g, 'AI');
  } catch (err) {
    console.warn('[my-schedule ocr]', err instanceof Error ? err.message : err);
    return '';
  } finally {
    try {
      if (fs.existsSync(tmpImgPath)) fs.unlinkSync(tmpImgPath);
    } catch {
      // Ignore cleanup failure
    }
  }
}

function extractTextLocally(fileName: string, mimeType: string, dataBase64: string): string {
  const ext = path.extname(fileName).toLowerCase();
  const buffer = Buffer.from(dataBase64, 'base64');

  if (ext === '.txt' || ext === '.csv' || mimeType.startsWith('text/')) {
    return buffer.toString('utf8');
  }
  if (ext === '.docx') return extractTextFromDocx(buffer);
  if (ext === '.xlsx') return extractTextFromXlsx(buffer);
  if (ext === '.pptx') return extractTextFromPptx(buffer);
  if (ext === '.pdf') return extractTextFromPdf(buffer);
  return '';
}

function to24h(hourStr: string, minStr?: string, ampm?: string): string | null {
  let h = Number.parseInt(hourStr, 10);
  const m = minStr ? Number.parseInt(minStr, 10) : 0;
  if (!Number.isFinite(h) || !Number.isFinite(m) || m < 0 || m > 59) return null;
  const ap = (ampm || '').toLowerCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  // Assume college hours (8 AM - 7 PM) for bare 1..7 without AM/PM
  if (!ap && h >= 1 && h <= 7) h += 12;
  if (h < 0 || h > 23) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function addOneHour(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  const total = Math.min(23 * 60 + 45, h * 60 + m + 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function parseTimeRange(line: string, fallbackStart: string): { startTime: string; endTime: string } {
  const re = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|—|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;
  const m = line.match(re);
  if (m) {
    const startAp = m[3] || m[6] || '';
    const endAp = m[6] || m[3] || '';
    const s = to24h(m[1], m[2], startAp);
    let e = to24h(m[4], m[5], endAp);
    if (s && e) {
      if (e <= s && !m[6]) {
        e = to24h(m[4], m[5], 'pm');
      }
      if (e && e > s) return { startTime: s, endTime: e };
    }
  }
  const single = line.match(/\b(\d{1,2})(?::(\d{2}))\s*(am|pm)?\b/i);
  if (single) {
    const s = to24h(single[1], single[2], single[3]);
    if (s) return { startTime: s, endTime: addOneHour(s) };
  }
  return { startTime: fallbackStart, endTime: addOneHour(fallbackStart) };
}

function parseDateFromText(line: string, defaultDate: string): string {
  const iso = line.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const dmy = line.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/);
  if (dmy) {
    const d = Number(dmy[1]);
    const mo = Number(dmy[2]);
    const y = Number(dmy[3]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  return defaultDate;
}

function detectScheduleType(line: string): PersonalScheduleType {
  const low = line.toLowerCase();
  if (/\b(library|reading|study|book|journal|reference|self[- ]study)\b/.test(low)) return 'Library';
  if (/\b(lab|practical|workshop|studio|hands[- ]on|coding|experiment|dsp|vlsi|cad|cam|compiler|forensics|i[- ]?spark|ispark)\b/.test(low)) {
    return 'Lab';
  }
  if (/\b(event|seminar|talk|keynote|conference|fest|hackathon|webinar|symposium|guest|lecture|orientation|induction|placement|drive|ppt|mock|meeting|viva|gd|interview|review|ceremony|club)\b/.test(low)) {
    return 'Event';
  }
  return 'Period';
}

const TOPIC_RULES: Array<{
  keywords: RegExp;
  venueIds: string[];
  label: string;
}> = [
  {
    keywords: /\b(d\/?ff[- ]?16|compiler|23csl307)\b/i,
    venueIds: ['ven-d-ff16', 'ven-d-lab'],
    label: 'Compiler Design / D-FF-16',
  },
  {
    keywords: /\b(d\/?ff[- ]?19|cse[- ]?iv)\b/i,
    venueIds: ['ven-d-ff19', 'ven-d-sem'],
    label: 'CSE-IV Theory',
  },
  {
    keywords: /\b(i[- ]?spark|ispark|23bhl305|communication skill|soft skill|english lab|pcs lab)\b/i,
    venueIds: ['ven-a-ispark', 'ven-g-sem'],
    label: 'Communication Skills / I Spark Lab',
  },
  {
    keywords: /\b(cyber|security|forensics|ctf|ethical hack|network security|cryptography|malware|soc)\b/i,
    venueIds: ['ven-b-cs-lab', 'ven-b-sem'],
    label: 'Cyber Security',
  },
  {
    keywords: /\b(data science|machine learning|ml\b|ai\b|artificial intelligence|deep learning|neural|nlp|python|analytics|big data|cse[- ]?ds|cse[- ]?ml|data mining|llm)\b/i,
    venueIds: ['ven-b-ds-lab', 'ven-b-sem'],
    label: 'AI / Data Science / ML',
  },
  {
    keywords: /\b(library|reading|book review|journal|self[- ]study|study hall|research paper|exam prep)\b/i,
    venueIds: ['ven-g-lib'],
    label: 'Central Library',
  },
  {
    keywords: /\b(placement|t&p|recruit|aptitude|interview|group discussion|\bgd\b|resume|mock|career|company drive|alumni|hr round)\b/i,
    venueIds: ['ven-g-aud', 'ven-g-sem', 'ven-g-int'],
    label: 'Training & Placement',
  },
  {
    keywords: /\b(ece|vlsi|dsp|embedded|signal|microprocessor|antenna|rf\b|communication|iot|verilog|arduino|sensor)\b/i,
    venueIds: ['ven-a-lab', 'ven-a-sem', 'ven-a-mtg'],
    label: 'ECE',
  },
  {
    keywords: /\b(eee|electrical|power system|smart grid|circuit|transformer|motor|control system|renewable|solar|plc|matlab)\b/i,
    venueIds: ['ven-c-lab', 'ven-c-sem'],
    label: 'EEE',
  },
  {
    keywords: /\b(mech|mechanical|civil|cad|cam|autocad|solidworks|bim|structural|concrete|surveying|thermo|fluid|robotics|cnc|manufacturing)\b/i,
    venueIds: ['ven-e-cad', 'ven-e-sem', 'ven-e-mtg'],
    label: 'Mech & Civil',
  },
  {
    keywords: /\b(diploma|polytechnic)\b/i,
    venueIds: ['ven-f-lab', 'ven-f-sem'],
    label: 'Diploma / Polytechnic',
  },
  {
    keywords: /\b(1st year|first year|freshers|induction|orientation|h&s|humanities|engineering math|engineering physics|engineering chemistry|calculus|bridge course)\b/i,
    venueIds: ['ven-h-sem', 'ven-h-mtg'],
    label: '1st Year (H&S)',
  },
  {
    keywords: /\b(cse|computer|software|dsa|data structure|algorithm|os\b|operating system|dbms|database|sql|java|web|react|node|cloud|devops|coding|hackathon|tech fest|keynote|convocation|annual)\b/i,
    venueIds: ['ven-d-lab', 'ven-d-sem', 'ven-d-aud'],
    label: 'CSE Core / Computing',
  },
];

export function assignVenueForTopic(
  rawText: string,
  type: PersonalScheduleType,
  venues: Venue[]
): {
  venue?: Venue;
  blockName: string;
  placeLabel: string;
  matchReason: string;
  confidence: 'high' | 'medium' | 'suggested';
} {
  const lower = rawText.toLowerCase();

  // 1. Exact venue code match (highest confidence)
  for (const v of venues) {
    const codeNorm = v.code.toLowerCase();
    const slashCode = codeNorm.replace(/-/g, '/');
    if (lower.includes(codeNorm) || lower.includes(slashCode)) {
      return {
        venue: v,
        blockName: v.building,
        placeLabel: `${v.name} (${v.code})`,
        matchReason: `Matched room code ${v.code}`,
        confidence: 'high',
      };
    }
  }

  // 2. Topic keyword rule match + prefer Lab / Seminar Hall / Auditorium / Meeting Room by type
  let matchedRule: (typeof TOPIC_RULES)[number] | null = null;
  for (const rule of TOPIC_RULES) {
    if (rule.keywords.test(rawText)) {
      matchedRule = rule;
      break;
    }
  }

  const prefersEventHall =
    type === 'Event' ||
    /\b(seminar|talk|keynote|conference|symposium|fest|guest|auditorium|ceremony|briefing)\b/i.test(rawText);
  const prefersMeeting = /\b(viva|meeting|panel|interview|gd\b|discussion|mentoring|sync)\b/i.test(rawText);
  const prefersLab =
    type === 'Lab' || /\b(lab|practical|workshop|studio|hands[- ]on|coding|experiment)\b/i.test(rawText);

  if (matchedRule) {
    const candidates = matchedRule.venueIds
      .map((id) => venues.find((v) => v.id === id))
      .filter((v): v is Venue => Boolean(v));

    if (candidates.length > 0) {
      let chosen = candidates[0];
      if (prefersEventHall) {
        chosen =
          candidates.find((c) => c.category === 'Auditorium') ||
          candidates.find((c) => c.category === 'Seminar Hall') ||
          venues.find((v) => v.building === chosen.building && v.category === 'Auditorium') ||
          venues.find((v) => v.building === chosen.building && v.category === 'Seminar Hall') ||
          chosen;
      } else if (prefersMeeting) {
        chosen =
          candidates.find((c) => c.category === 'Meeting Room') ||
          venues.find((v) => v.building === chosen.building && v.category === 'Meeting Room') ||
          chosen;
      } else if (prefersLab) {
        chosen =
          candidates.find((c) => c.category === 'Lab & Studio') ||
          venues.find((v) => v.building === chosen.building && v.category === 'Lab & Studio') ||
          chosen;
      }
      return {
        venue: chosen,
        blockName: chosen.building,
        placeLabel: `${chosen.name} (${chosen.code})`,
        matchReason: `Matched topic "${matchedRule.label}" → ${chosen.category}`,
        confidence: 'high',
      };
    }
  }

  // 3. Fallback by schedule type alone
  if (type === 'Library') {
    const lib = venues.find((v) => v.id === 'ven-g-lib');
    if (lib) {
      return {
        venue: lib,
        blockName: lib.building,
        placeLabel: `${lib.name} (${lib.code})`,
        matchReason: 'Assigned Central Library Reading Hall',
        confidence: 'high',
      };
    }
  }
  if (prefersEventHall) {
    const hall = venues.find((v) => v.id === 'ven-d-aud') || venues.find((v) => v.category === 'Seminar Hall');
    if (hall) {
      return {
        venue: hall,
        blockName: hall.building,
        placeLabel: `${hall.name} (${hall.code})`,
        matchReason: `Assigned ${hall.category} for event/talk`,
        confidence: 'medium',
      };
    }
  }
  if (prefersLab) {
    const lab = venues.find((v) => v.id === 'ven-d-lab') || venues.find((v) => v.category === 'Lab & Studio');
    if (lab) {
      return {
        venue: lab,
        blockName: lab.building,
        placeLabel: `${lab.name} (${lab.code})`,
        matchReason: 'Assigned Lab & Studio for practical session',
        confidence: 'medium',
      };
    }
  }
  const fallback = venues.find((v) => v.id === 'ven-d-ff19') || venues[0];
  return {
    venue: fallback,
    blockName: fallback?.building || 'D Block',
    placeLabel: fallback ? `${fallback.name} (${fallback.code})` : 'General Classroom',
    matchReason: 'General room suggestion (you can change it)',
    confidence: 'suggested',
  };
}

function cleanLineTitle(line: string): string {
  return line
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')
    .replace(/\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}\b/g, '')
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|–|—|to)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/gi, '')
    .replace(/^[•\-\*\d\.\)\s\|]+/, '')
    .replace(/\|+/g, ' · ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 95);
}

function parseLinesToSuggestions(
  text: string,
  defaultDate: string,
  venues: Venue[]
): AnalyzedScheduleSuggestion[] {
  const rawLines = normalizeText(text)
    .split('\n')
    .flatMap((line) => (line.includes(';') ? line.split(';') : [line]))
    .map((l) => l.trim())
    .filter((l) => l.length >= 3);

  const suggestions: AnalyzedScheduleSuggestion[] = [];
  const defaultSlots = ['09:00', '10:00', '11:00', '13:30', '14:30', '15:30', '16:30'];

  for (const line of rawLines) {
    // Skip obvious CSV header rows
    if (/^(subject|title|topic|event|time|date|day)\s*[|,]/i.test(line) && !/\d/.test(line)) {
      continue;
    }
    const type = detectScheduleType(line);
    const fallbackStart = defaultSlots[suggestions.length % defaultSlots.length];
    const { startTime, endTime } = parseTimeRange(line, fallbackStart);
    const date = parseDateFromText(line, defaultDate);
    const title = cleanLineTitle(line) || line.slice(0, 90);
    if (title.length < 3) continue;

    const assigned = assignVenueForTopic(line, type, venues);
    suggestions.push({
      title,
      type,
      date,
      startTime,
      endTime,
      venueId: assigned.venue?.id,
      venueName: assigned.venue?.name || assigned.placeLabel,
      venueCode: assigned.venue?.code,
      blockName: assigned.blockName,
      placeLabel: assigned.placeLabel,
      matchReason: assigned.matchReason,
      confidence: assigned.confidence,
    });
    if (suggestions.length >= 25) break;
  }

  return suggestions;
}

function parseJsonSafely<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  const unfenced = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  return JSON.parse(unfenced) as T;
}

export async function analyzePersonalScheduleInput(params: {
  fileName?: string;
  mimeType?: string;
  dataBase64?: string;
  pastedText?: string;
  defaultDate: string;
  venues: Venue[];
}): Promise<AnalyzeScheduleResponse> {
  const fileName = String(params.fileName ?? '').trim();
  const mimeType = String(params.mimeType ?? '').trim().toLowerCase();
  const dataBase64 = String(params.dataBase64 ?? '').replace(/^data:[^;]+;base64,/, '').trim();
  const pastedText = String(params.pastedText ?? '').trim();
  const { defaultDate, venues } = params;

  // 1. If Gemini API key IS configured and a file/image is uploaded, use Gemini Vision / Document AI
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (apiKey && dataBase64 && mimeType) {
    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'univenue-campus' } },
      });
      const venueListText = venues
        .map((v) => `${v.id}: ${v.name} (${v.code}) | ${v.building} | ${v.category} | ${v.description}`)
        .join('\n');

      const isImage = mimeType.startsWith('image/');
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction:
          'You read campus timetables, event posters, circulars, or notes (images or documents) and assign the BEST matching campus room, lab, seminar hall, auditorium, or library from the provided venue list based on the topic.',
        input: [
          isImage
            ? { type: 'image', mime_type: mimeType, data: dataBase64 }
            : { type: 'document', mime_type: mimeType, data: dataBase64 },
          {
            type: 'text',
            text: `Extract every class period, lab, library session, or event from "${fileName}". Use date ${defaultDate} if none is listed, and 24-hour HH:MM times. Match each topic to the best venueId from:\n${venueListText}\n${pastedText ? `Extra user note: ${pastedText}` : ''}`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              extractedText: { type: 'string' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    type: { type: 'string' },
                    date: { type: 'string' },
                    startTime: { type: 'string' },
                    endTime: { type: 'string' },
                    venueId: { type: 'string' },
                    matchReason: { type: 'string' },
                  },
                  required: ['title', 'type', 'date', 'startTime', 'endTime', 'venueId', 'matchReason'],
                },
              },
            },
            required: ['extractedText', 'items'],
          },
        },
      });

      const parsed = parseJsonSafely<{
        extractedText?: string;
        items?: Array<Record<string, string>>;
      }>(interaction.output_text, { extractedText: '', items: [] });

      const mapped: AnalyzedScheduleSuggestion[] = (parsed.items ?? []).slice(0, 25).map((raw) => {
        const typeCandidate = String(raw.type || 'Period');
        const type: PersonalScheduleType =
          typeCandidate === 'Lab' || typeCandidate === 'Library' || typeCandidate === 'Event'
            ? typeCandidate
            : 'Period';
        const matched = venues.find((v) => v.id === raw.venueId) || assignVenueForTopic(raw.title || '', type, venues).venue;
        return {
          title: String(raw.title || 'Scheduled item').slice(0, 95),
          type,
          date: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.date || '')) ? String(raw.date) : defaultDate,
          startTime: /^\d{2}:\d{2}$/.test(String(raw.startTime || '')) ? String(raw.startTime) : '09:00',
          endTime: /^\d{2}:\d{2}$/.test(String(raw.endTime || '')) ? String(raw.endTime) : '10:00',
          venueId: matched?.id,
          venueName: matched?.name || 'General Room',
          venueCode: matched?.code,
          blockName: matched?.building || 'Campus',
          placeLabel: matched ? `${matched.name} (${matched.code})` : 'General Room',
          matchReason: String(raw.matchReason || 'Matched by topic from file'),
          confidence: 'high',
        };
      });

      if (mapped.length > 0) {
        return {
          ok: true,
          engine: 'gemini',
          fileName: fileName || 'Uploaded file',
          extractedTextPreview: String(parsed.extractedText ?? '').slice(0, 1000),
          needsManualText: false,
          message: `Read ${mapped.length} item${mapped.length === 1 ? '' : 's'} and assigned matching campus rooms, labs, and seminar halls.`,
          suggestions: mapped,
        };
      }
    } catch (err) {
      console.warn('[my-schedule analyze] Gemini fallback to local parser:', err instanceof Error ? err.message : err);
    }
  }

  // 2. Local zero-error parser + built-in Windows OCR (works without any API key!)
  let combinedText = pastedText;
  let usedImageOcr = false;
  if (dataBase64 && fileName) {
    let fileText = extractTextLocally(fileName, mimeType, dataBase64);
    if (!fileText.trim()) {
      const ocrText = await extractTextFromImageWindowsOcr(fileName, mimeType, dataBase64);
      if (ocrText.trim()) {
        fileText = ocrText;
        usedImageOcr = true;
      }
    }
    if (fileText.trim()) {
      combinedText = pastedText ? `${pastedText}\n${fileText}` : fileText;
    }
  }

  const normalized = normalizeText(combinedText);
  if (normalized.length >= 3) {
    const suggestions = parseLinesToSuggestions(normalized, defaultDate, venues);
    return {
      ok: true,
      engine: 'local',
      fileName: fileName || 'Your topics',
      extractedTextPreview: normalized.slice(0, 1500),
      needsManualText: false,
      message: usedImageOcr
        ? `Read text from your photo and matched ${suggestions.length} item${suggestions.length === 1 ? '' : 's'} to campus rooms.`
        : `Found ${suggestions.length} item${suggestions.length === 1 ? '' : 's'} and matched them to campus rooms.`,
      suggestions,
    };
  }

  // 3. Image / scanned PDF with no readable text detected:
  //    Try filename topic match and prompt cleanly to type/paste lines while viewing their picture!
  const cleanedFileName = fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[_\-]+/g, ' ')
    .replace(/\b(whatsapp image|screenshot|img|photo|scan|document|file|copy|\d{4}|\d{2}\.\d{2}\.\d{2}|am|pm|at)\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const filenameSuggestions =
    cleanedFileName.length >= 4 && /[a-zA-Z]{3,}/.test(cleanedFileName)
      ? parseLinesToSuggestions(cleanedFileName, defaultDate, venues)
      : [];

  return {
    ok: true,
    engine: 'local',
    fileName: fileName || 'Image',
    extractedTextPreview: '',
    needsManualText: true,
    message:
      'Could not read clear text from that photo. Try a sharper image or paste topics below (e.g. "AI Lab 10:00-12:00").',
    suggestions: filenameSuggestions,
  };
}
