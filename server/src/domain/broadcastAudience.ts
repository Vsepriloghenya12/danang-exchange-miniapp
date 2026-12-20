import type { UserStatus } from "./status.js";

export const BROADCAST_STATUSES = ["standard", "silver", "gold"] as const satisfies readonly UserStatus[];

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
export type BroadcastActivity = Exclude<BroadcastSegment, UserStatus>;
export const BROADCAST_ACTIVITIES = ["all", "rates", "opened_no_exchange", "inactive"] as const satisfies readonly BroadcastActivity[];
export const BROADCAST_PERIODS = [7, 14, 30, 60, 90] as const;
export type BroadcastPeriod = typeof BROADCAST_PERIODS[number];
export type BroadcastFilter = { segment: BroadcastSegment; days?: BroadcastPeriod; statuses?: UserStatus[] };

export function usesBroadcastPeriod(segment: BroadcastSegment) {
  return segment === "rates" || segment === "opened_no_exchange" || segment === "inactive";
}
