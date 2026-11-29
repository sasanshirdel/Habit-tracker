import {
  AppleIcon,
  BikeIcon,
  BookOpenIcon,
  BrainIcon,
  CheckIcon,
  CoffeeIcon,
  DropletIcon,
  DumbbellIcon,
  FootprintsIcon,
  HeartIcon,
  LeafIcon,
  ListTodoIcon,
  MoonIcon,
  MusicIcon,
  PenLineIcon,
  SmileIcon,
  SunIcon,
  TimerIcon,
  UsersIcon,
  WalletIcon,
  type LucideIcon,
} from 'lucide-react';

/**
 * The icons the habit dialog offers (P3-07, ADR-0035). The API stores a free icon token
 * (`habitIconTokenSchema`, ADR-0032); a token this list does not know shows the default check.
 */
export const HABIT_ICONS = {
  check: CheckIcon,
  book: BookOpenIcon,
  dumbbell: DumbbellIcon,
  droplet: DropletIcon,
  moon: MoonIcon,
  heart: HeartIcon,
  leaf: LeafIcon,
  brain: BrainIcon,
  pen: PenLineIcon,
  footprints: FootprintsIcon,
  apple: AppleIcon,
  music: MusicIcon,
  sun: SunIcon,
  coffee: CoffeeIcon,
  bike: BikeIcon,
  smile: SmileIcon,
  // P3-10: icons of the template library (ADR-0038).
  list: ListTodoIcon,
  timer: TimerIcon,
  wallet: WalletIcon,
  users: UsersIcon,
} as const satisfies Record<string, LucideIcon>;

export type HabitIconToken = keyof typeof HABIT_ICONS;
export const HABIT_ICON_TOKENS = Object.keys(HABIT_ICONS) as HabitIconToken[];

export function habitIconOf(token: string | null): LucideIcon {
  return (token && (HABIT_ICONS as Record<string, LucideIcon>)[token]) || CheckIcon;
}
