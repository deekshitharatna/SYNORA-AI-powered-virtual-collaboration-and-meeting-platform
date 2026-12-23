import type { MeetingSummaryRecord } from '../services/apiClient';

function sanitizeFilenameSegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'meeting';
}

export function formatSummaryModeLabel(summary: MeetingSummaryRecord): string {
  if (summary.summaryMode === 'ai_gemini') {
    return `AI Summary (${summary.modelName || 'Gemini'})`;
  }
  if (summary.summaryMode === 'extractive_fallback') {
    return 'Extractive Fallback (Basic Summary)';
  }
  return 'Not Generated';
}

export function buildSummaryPlainText(summary: MeetingSummaryRecord): string {
  const lines: string[] = [];
  lines.push('SYNORA MEETING SUMMARY & KEY POINTS');
  lines.push('==================================================');
  lines.push(`Meeting Title: ${summary.meetingTitle}`);
  lines.push(`Meeting Code:  ${summary.meetingCode}`);
  lines.push(`Host:          @${summary.hostUsername}`);
  lines.push(`Meeting State: ${summary.meetingStatus.toUpperCase()}`);
  lines.push(`Summary Mode:  ${formatSummaryModeLabel(summary)}`);
  if (summary.generatedAt) {
    lines.push(`Generated At:  ${new Date(summary.generatedAt).toLocaleString()}`);
  }
  if (summary.transcriptRetentionNote) {
    lines.push(`Privacy Note:  ${summary.transcriptRetentionNote}`);
  }
  if (summary.aiFallbackReason) {
    lines.push(`Mode Note:     ${summary.aiFallbackReason}`);
  }
  lines.push('');

  lines.push('1. MEETING OVERVIEW');
  lines.push('-------------------');
  lines.push(summary.overview || 'No meeting overview available.');
  lines.push('');

  lines.push('2. MAIN TOPICS DISCUSSED');
  lines.push('------------------------');
  if (summary.topicsDiscussed.length === 0) {
    lines.push('- None captured.');
  } else {
    summary.topicsDiscussed.forEach((topic) => lines.push(`- ${topic}`));
  }
  lines.push('');

  lines.push('3. IMPORTANT POINTS');
  lines.push('-------------------');
  if (summary.importantPoints.length === 0) {
    lines.push('- None captured.');
  } else {
    summary.importantPoints.forEach((point) => lines.push(`- ${point}`));
  }
  lines.push('');

  lines.push('4. DECISIONS MADE');
  lines.push('-----------------');
  if (summary.decisionsMade.length === 0) {
    lines.push('- No explicit decisions recorded.');
  } else {
    summary.decisionsMade.forEach((decision) => lines.push(`- ${decision}`));
  }
  lines.push('');

  lines.push('5. ACTION ITEMS');
  lines.push('---------------');
  if (summary.actionItems.length === 0) {
    lines.push('- No explicit action items recorded.');
  } else {
    summary.actionItems.forEach((item) => {
      const check = item.status === 'completed' ? '[x]' : '[ ]';
      const assignee = item.assignedTo ?? 'Unassigned';
      const due = item.dueDate ?? 'No deadline mentioned';
      lines.push(`${check} ${item.description} (Assignee: ${assignee} | Due: ${due})`);
    });
  }
  lines.push('');

  lines.push('6. UNRESOLVED QUESTIONS');
  lines.push('-----------------------');
  if (summary.unresolvedQuestions.length === 0) {
    lines.push('- None recorded.');
  } else {
    summary.unresolvedQuestions.forEach((question) => lines.push(`- ${question}`));
  }
  lines.push('');

  lines.push('7. CONCLUSION');
  lines.push('-------------');
  lines.push(summary.conclusion || 'No conclusion recorded.');
  lines.push('');

  if (summary.transcriptSegments.length > 0) {
    lines.push('RETAINED MEETING TRANSCRIPT');
    lines.push('---------------------------');
    summary.transcriptSegments.forEach((seg) => {
      const ts = new Date(seg.timestampIso).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      lines.push(`[${ts}] ${seg.speakerDisplayName} (@${seg.speakerUsername}): ${seg.text}`);
    });
    lines.push('');
  }

  return lines.join('\n');
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1500);
}

export function downloadSummaryTxt(summary: MeetingSummaryRecord): void {
  const content = buildSummaryPlainText(summary);
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const slug = sanitizeFilenameSegment(summary.meetingCode);
  triggerBlobDownload(blob, `synora-summary-${slug}.txt`);
}

function toPdfAscii(text: string): string {
  // Replace common Unicode punctuation with ASCII equivalents and strip non-printable chars
  const normalized = text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2022/g, '*')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E]/g, '?');
  return normalized.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapText(text: string, maxChars: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const wrapped: string[] = [];
  let current = '';

  for (const word of words) {
    if (word.length > maxChars) {
      if (current) {
        wrapped.push(current);
        current = '';
      }
      for (let i = 0; i < word.length; i += maxChars) {
        wrapped.push(word.slice(i, i + maxChars));
      }
      continue;
    }

    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      wrapped.push(current);
      current = word;
    }
  }
  if (current) {
    wrapped.push(current);
  }
  return wrapped;
}

interface PdfLine {
  text: string;
  font: 'F1' | 'F2';
  size: number;
  leading: number;
}

function buildPdfLines(summary: MeetingSummaryRecord): PdfLine[] {
  const lines: PdfLine[] = [];
  const pushHeading = (title: string) => {
    lines.push({ text: '', font: 'F1', size: 10, leading: 8 });
    lines.push({ text: title, font: 'F2', size: 12, leading: 17 });
  };
  const pushBody = (text: string, indent = '') => {
    const maxChars = indent ? 82 : 86;
    const wrapped = wrapText(text, maxChars);
    if (wrapped.length === 0) return;
    wrapped.forEach((part, idx) => {
      lines.push({
        text: `${idx === 0 ? indent : indent ? '  ' : ''}${part}`,
        font: 'F1',
        size: 10,
        leading: 14,
      });
    });
  };

  lines.push({ text: 'SYNORA MEETING SUMMARY & KEY POINTS', font: 'F2', size: 16, leading: 22 });
  lines.push({
    text: `${summary.meetingTitle} (${summary.meetingCode.toUpperCase()})`,
    font: 'F2',
    size: 11,
    leading: 16,
  });
  lines.push({
    text: `Host: @${summary.hostUsername} | Status: ${summary.meetingStatus} | Mode: ${formatSummaryModeLabel(summary)}`,
    font: 'F1',
    size: 9.5,
    leading: 14,
  });
  if (summary.generatedAt) {
    lines.push({
      text: `Generated: ${new Date(summary.generatedAt).toLocaleString()}`,
      font: 'F1',
      size: 9.5,
      leading: 14,
    });
  }
  if (summary.aiFallbackReason) {
    pushBody(`Note: ${summary.aiFallbackReason}`);
  }

  pushHeading('1. Meeting Overview');
  pushBody(summary.overview || 'No meeting overview available.');

  pushHeading('2. Main Topics Discussed');
  if (summary.topicsDiscussed.length === 0) {
    pushBody('None captured.', '- ');
  } else {
    summary.topicsDiscussed.forEach((t) => pushBody(t, '- '));
  }

  pushHeading('3. Important Points');
  if (summary.importantPoints.length === 0) {
    pushBody('None captured.', '- ');
  } else {
    summary.importantPoints.forEach((p) => pushBody(p, '- '));
  }

  pushHeading('4. Decisions Made');
  if (summary.decisionsMade.length === 0) {
    pushBody('No explicit decisions recorded.', '- ');
  } else {
    summary.decisionsMade.forEach((d) => pushBody(d, '- '));
  }

  pushHeading('5. Action Items');
  if (summary.actionItems.length === 0) {
    pushBody('No explicit action items recorded.', '- ');
  } else {
    summary.actionItems.forEach((item) => {
      const prefix = item.status === 'completed' ? '[Done] ' : '[Todo] ';
      const assignee = item.assignedTo ?? 'Unassigned';
      const due = item.dueDate ?? 'No deadline mentioned';
      pushBody(`${prefix}${item.description} (Assignee: ${assignee} | Due: ${due})`, '- ');
    });
  }

  pushHeading('6. Unresolved Questions');
  if (summary.unresolvedQuestions.length === 0) {
    pushBody('None recorded.', '- ');
  } else {
    summary.unresolvedQuestions.forEach((q) => pushBody(q, '- '));
  }

  pushHeading('7. Conclusion');
  pushBody(summary.conclusion || 'No conclusion recorded.');

  if (summary.transcriptSegments.length > 0) {
    pushHeading('Retained Meeting Transcript');
    summary.transcriptSegments.forEach((seg) => {
      const ts = new Date(seg.timestampIso).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      pushBody(`[${ts}] ${seg.speakerDisplayName} (@${seg.speakerUsername}): ${seg.text}`);
    });
  }

  return lines;
}

function buildPdfBytes(summary: MeetingSummaryRecord): Uint8Array {
  const lines = buildPdfLines(summary);
  const pageWidth = 612;
  const pageHeight = 792;
  const marginX = 52;
  const topY = 744;
  const bottomY = 56;

  // Paginate lines cleanly
  const pages: string[] = [];
  let currentOps: string[] = [];
  let y = topY;

  const flushPage = () => {
    if (currentOps.length === 0) return;
    pages.push(`BT\n${currentOps.join('\n')}\nET\n`);
    currentOps = [];
    y = topY;
  };

  for (const line of lines) {
    if (y - line.leading < bottomY) {
      flushPage();
    }
    if (line.text) {
      currentOps.push(
        `/${line.font} ${line.size} Tf 1 0 0 1 ${marginX} ${y.toFixed(1)} Tm (${toPdfAscii(line.text)}) Tj`,
      );
    }
    y -= line.leading;
  }
  flushPage();
  if (pages.length === 0) {
    pages.push('BT\n/F1 11 Tf 1 0 0 1 52 740 Tm (No summary content available.) Tj\nET\n');
  }

  // Build PDF objects:
  // 1 = Catalog, 2 = Pages, 3 = F1 Helvetica, 4 = F2 Helvetica-Bold,
  // Then pairs per page: (Page object, Content stream object)
  const objects: string[] = [];
  const firstPageObjId = 5;
  const pageIds: number[] = [];

  for (let i = 0; i < pages.length; i++) {
    pageIds.push(firstPageObjId + i * 2);
  }

  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>\nendobj\n`,
  );
  objects.push(
    `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`,
  );
  objects.push(
    `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n`,
  );

  for (let i = 0; i < pages.length; i++) {
    const pageObjId = firstPageObjId + i * 2;
    const contentObjId = pageObjId + 1;
    const stream = pages[i];
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }

  const xrefOffset = pdf.length;
  const totalObjects = objects.length + 1;
  pdf += `xref\n0 ${totalObjects}\n`;
  pdf += `0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${totalObjects} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  const bytes = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i++) {
    bytes[i] = pdf.charCodeAt(i) & 0xff;
  }
  return bytes;
}

export function downloadSummaryPdf(summary: MeetingSummaryRecord): void {
  const bytes = buildPdfBytes(summary);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  const slug = sanitizeFilenameSegment(summary.meetingCode);
  triggerBlobDownload(blob, `synora-summary-${slug}.pdf`);
}
