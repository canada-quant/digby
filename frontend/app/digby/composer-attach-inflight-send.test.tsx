import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import enComposer from '../../lib/i18n/catalogs/en-CA/composer';
import frComposer from '../../lib/i18n/catalogs/fr-CA/composer';

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const PAGE = read('./page.tsx');
const VIEW = read('./components/CodeSessionView.tsx');
const TYPES = read('./components/code-session-types.ts');
const SUP = read('./management/SupervisorChatTab.tsx');

describe('composer attachment in-flight send guard', () => {
  it('defines en-CA and fr-CA uploadingAttachments strings', () => {
    expect(enComposer.uploadingAttachments.length).toBeGreaterThan(10);
    expect(frComposer.uploadingAttachments.length).toBeGreaterThan(10);
  });

  it('tracks counted per-bucket attachBusy across processFiles and blocks home send while uploading', () => {
    expect(PAGE).toContain('const attachBusyCountByChatRef = useRef<Map<string, number>>(new Map());');
    expect(PAGE).toContain('beginBucketAttachBusy(bucketKey);');
    expect(PAGE).toContain('endBucketAttachBusy(bucketKey);');
    expect(PAGE).toContain("if (attachBusy) {\n        toast.error(tComposer('uploadingAttachments'));\n        return;\n      }");
    expect(PAGE).toContain('attachmentsUploading: attachBusy,');
    expect(PAGE).toContain('canSubmit={(hasText || attachments.length > 0) && !attachBusy}');
  });

  it('forwards attachmentsUploading on PlainSessionProps and guards CodeSessionView send + coding IO', () => {
    expect(TYPES).toContain('attachmentsUploading?: boolean;');
    expect(VIEW).toContain('const attachIoRef = useRef(0);');
    expect(VIEW).toContain('reader.onerror = () => endAttachIo();');
    expect(VIEW).toContain('}).finally(endAttachIo);');
    expect(VIEW).toContain('if (!opts?.overrideUploads && (plainCfg?.attachmentsUploading || attachIoRef.current > 0)) {');
    expect(VIEW).toContain('&& !(plain && plain.attachmentsUploading) && !attachIo)}');
  });

  it('guards SupervisorChatTab send and canSubmit with counted attachBusy', () => {
    expect(SUP).toContain('const attachBusyRef = useRef(0);');
    expect(SUP).toContain("if (attachBusyRef.current > 0) {\n      toast.error(tComposer('uploadingAttachments'));\n      return;\n    }");
    expect(SUP).toContain('canSubmit={(hasText || attachments.length > 0) && !sending && !attachBusy}');
  });
});
