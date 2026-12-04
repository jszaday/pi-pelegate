declare const require: (id: string) => any;
export const socket = () => require("node:process").env.HC_SOCKET;
