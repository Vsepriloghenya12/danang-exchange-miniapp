export const BROADCAST_AUDIENCES = {
  all: "Все клиенты",
  standard: "Бронза (Стандарт)",
  silver: "Серебро",
  gold: "Золото",
  rates: "Открывали «Все курсы»",
  opened_no_exchange: "Открывали приложение без обмена",
  inactive: "Давно не обменивали",
};

export type BroadcastSegment = keyof typeof BROADCAST_AUDIENCES;
export const BROADCAST_PERIODS = [7, 14, 30, 60, 90] as const;
export type BroadcastPeriod = typeof BROADCAST_PERIODS[number];
export type BroadcastFilter = { segment: BroadcastSegment; days?: BroadcastPeriod };

export function usesBroadcastPeriod(segment: BroadcastSegment) {
  return segment === "rates" || segment === "opened_no_exchange" || segment === "inactive";
}
