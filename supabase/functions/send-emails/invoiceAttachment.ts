import { PDFDocument, StandardFonts, rgb } from "npm:pdf-lib@1.17.1";
import { agreementLogo } from "../_shared/agreementLogo.js";

export async function invoiceAttachment(reference: string, customer: string, vehicle: string, statement: string) {
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const logo = await pdf.embedPng(agreementLogo);
  const supported = new Set(regular.getCharacterSet());
  const printable = (value: string) => Array.from(value.normalize("NFC"), c => supported.has(c.codePointAt(0)!) ? c : "?").join("");
  const heading = rgb(0.07, 0.26, 0.18);
  function invoicePage() {
    const page = pdf.addPage([612,792]);
    page.drawRectangle({ x:0, y:0, width:612, height:792, color:rgb(1,1,1) });
    return page;
  }
  let page = invoicePage();
  page.drawImage(logo, {x:48, y:704, width:135, height:135*logo.height/logo.width});
  page.drawText("INVOICE", { x:436, y:728, size:23, font:bold, color:heading });
  page.drawLine({ start:{x:48,y:690}, end:{x:564,y:690}, thickness:1, color:heading });
  let y = 663;
  for (const line of [customer, "Rental " + reference + " · " + vehicle, "", ...statement.split("\n")]) {
    let rest = printable(line);
    do {
      if (y < 54) { page = invoicePage(); y = 730; }
      let end = Math.min(rest.length,120);
      while (end > 1 && regular.widthOfTextAtSize(rest.slice(0,end),11)>516) end--;
      if (end < rest.length && rest.lastIndexOf(" ",end)>0) end=rest.lastIndexOf(" ",end);
      page.drawText(rest.slice(0,end), { x:48, y, size:11, font:line === "Paid in full" || line.startsWith("Total still owed:") ? bold : regular });
      y-=17; rest=rest.slice(end).trimStart();
    } while (rest);
  }
  pdf.setTitle("Rent Me CT invoice " + reference);
  return { filename: "Rent-Me-CT-Invoice-" + reference.replace(/[^\w.-]/g,"-") + ".pdf", content: await pdf.saveAsBase64(), type:"application/pdf", disposition:"attachment" };
}
