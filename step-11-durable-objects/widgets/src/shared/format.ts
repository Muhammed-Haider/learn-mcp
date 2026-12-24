// Number formatting shared by the widgets. Amounts are in Pakistani rupees,
// as the tools return them. The host's locale (when it sends one) decides the
// digit grouping, so a user sees numbers the way their chat shows them.

export function pkrFormatter(locale: string | undefined): Intl.NumberFormat {
  return new Intl.NumberFormat(locale ?? "en-PK", { style: "currency", currency: "PKR", maximumFractionDigits: 0 });
}

export function countFormatter(locale: string | undefined): Intl.NumberFormat {
  return new Intl.NumberFormat(locale ?? "en-PK");
}
