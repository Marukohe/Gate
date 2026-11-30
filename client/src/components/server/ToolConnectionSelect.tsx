import type { MonitorServer } from '../../../../server/src/types';
import { connectionLabel } from '@/lib/server-groups';
import { SelectMenu } from '@/components/ui/select-menu';

export function ToolConnectionSelect({ connections, value, onChange, disabled }: {
  connections: MonitorServer[]; value: string; onChange: (id: string) => void; disabled?: boolean;
}) {
  return <label className="form-field">Tool
    <SelectMenu aria-label="Tool" value={value} disabled={disabled} onValueChange={onChange}
      options={connections.map((connection) => ({ value: connection.id, label: connectionLabel(connection, connections) }))} />
  </label>;
}
