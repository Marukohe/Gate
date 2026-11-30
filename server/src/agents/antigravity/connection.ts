import { connectAcp, type AcpConnector } from '../acp/connection.js';

export const agy = { id: 'agy', name: 'Antigravity', executable: 'agy' };
export const AGY_ACP_ARGS = ['acp', '--dangerously-skip-permissions'];
export const connectAgy: AcpConnector = (settings, signal) => connectAcp(settings, signal, { ...agy, args: AGY_ACP_ARGS });
