export const excelLimit = 1024 * 1024;
export const excelName = (name) => typeof name === "string" && /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,114}\.xlsx$/iu.test(name);
export const excelMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
