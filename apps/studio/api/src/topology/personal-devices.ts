export const PERSONAL_DEVICES = ['phone', 'computer'] as const;
export type PersonalDevice = (typeof PERSONAL_DEVICES)[number];
