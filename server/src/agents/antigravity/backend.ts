import { AcpBackend } from '../acp/backend.js';
import type { AcpConnector } from '../acp/connection.js';
import { agy, connectAgy } from './connection.js';
import { accountUsage } from './usage.js';

export class AgyService extends AcpBackend {
  constructor(connector: AcpConnector = connectAgy) {
    super(agy, connector, { autoApprove: true,
      historyNote: 'agy currently omits image attachments when reloading native history after reconnecting.' });
  }

  async accountUsage(serverId: string) {
    const rpc = await this.agentConnection(serverId);
    let raw: string;
    try {
      raw = await rpc.runTool(['--print', '/usage', '--output-format', 'json', '--print-timeout', '12s'], 15_000);
    } catch {
      throw new Error('Could not read account limits from the remote Antigravity CLI.');
    }
    return accountUsage(raw);
  }
}
