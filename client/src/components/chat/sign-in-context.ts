import { createContext } from 'react';

export interface SignInState {
  toolName: string; serverName: string; signedIn: boolean; checking: boolean; open?: () => void;
  /** The failure that can still be put right. Earlier ones are history. */
  current?: string;
}
export const SignInContext = createContext<SignInState | null>(null);
