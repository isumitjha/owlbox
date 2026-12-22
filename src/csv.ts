/**
 * One CSV cell. Text that a spreadsheet would run as a formula (=, +, -, @, tab or CR first) is
 * prefixed with an apostrophe, because customers write the messages that end up here. Cells with
 * a comma or a semicolon (the separator in many locales) are quoted.
 */
export function cell(value: string | number | null): string {
    if (value === null) return "";
    let text = String(value);
    if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",;\t\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csv(header: string[], rows: (string | number | null)[][]): string {
    return `${[header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
}
