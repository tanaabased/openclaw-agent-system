import {
  type CliDiagnosticOptions,
  type CliSummaryLine,
  writeCliJson,
  writeCliSummary,
} from './output.ts';

export function presentCredential(
  options: CliDiagnosticOptions,
  result: unknown,
  credential: Omit<CliSummaryLine, 'label'>,
  source: string,
  store?: string,
  gateway?: CliSummaryLine,
) {
  if (options.json) return writeCliJson(options.output, result);
  writeCliSummary(
    options.output,
    [
      { ...credential, label: 'credential' },
      ...(store ? [{ label: 'store', style: 'target' as const, value: store }] : []),
      { label: 'input source', style: 'field', value: source },
      ...(gateway ? [gateway] : []),
    ],
    options.styles,
    { rowPadding: 0, terminalColumns: options.terminalColumns },
  );
}
