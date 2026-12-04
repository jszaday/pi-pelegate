import { env } from "node:process";
export const socket = () => env.HC_SOCKET;
