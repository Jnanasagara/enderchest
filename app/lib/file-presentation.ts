const presentations = {
  pdf: { kind: "pdf", label: "PDF document", badge: "PDF" },
  spreadsheet: { kind: "spreadsheet", label: "Spreadsheet", badge: "SHEET" },
  document: { kind: "document", label: "Word document", badge: "WORD" },
  text: { kind: "text", label: "Text file", badge: "TXT" },
  image: { kind: "image", label: "Image", badge: null },
  file: { kind: "file", label: "File", badge: null },
} as const;

export function filePresentation(file: { name: string; mimeType?: string; mime_type?: string }) {
  const mime = (file.mimeType || file.mime_type || "").split(";")[0].trim().toLowerCase();
  const extension = file.name.includes(".") ? file.name.split(".").at(-1)!.toLowerCase() : "";
  if (mime === "application/pdf" || extension === "pdf") return presentations.pdf;
  if (["xls", "xlsx", "xlsm", "ods", "csv", "tsv"].includes(extension)
    || ["application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.ms-excel.sheet.macroenabled.12", "application/vnd.oasis.opendocument.spreadsheet", "text/csv", "text/tab-separated-values"].includes(mime)) return presentations.spreadsheet;
  if (["doc", "docx"].includes(extension)
    || ["application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"].includes(mime)) return presentations.document;
  if (extension === "txt" || mime === "text/plain") return presentations.text;
  if (mime.startsWith("image/")) return presentations.image;
  return presentations.file;
}
