export function minimumVndSellAmount(sellCurrency: string, buyCurrency: string): number {
  if (sellCurrency !== "VND") return 0;
  if (buyCurrency === "RUB") return 3_000_000;
  if (buyCurrency === "VND") return 2_500_000;
  return 0;
}
