export const officeLimit = 1024 * 1024;
export const officeMime = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
};

export function officeFormat(name) {
  if (typeof name !== "string" || name.length > 120) return;
  return /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.(xlsx|docx|pdf)$/iu.exec(name)?.[1].toLowerCase();
}

export const isDocument = format => format === "docx" || format === "pdf";
export const isOffice = format => format === "xlsx" || isDocument(format);
