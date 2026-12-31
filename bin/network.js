import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';

const VIRTUAL_OR_VPN_IFACE_RE = /^(?:lo\d*|docker\d*|br-[0-9a-f]+|veth|cni\d*|flannel|kube-|podman|nerdctl|lxc|lxd|incus|virbr|vmnet|vboxnet|vnic|vethernet|hyperv|tun\d*|tap\d*|utun\d*|wg\d*|tailscale\d*|zt|ppp\d*|ipsec|nordlynx|mullvad|proton|warp|cloudflare|awdl\d*|llw\d*|anpi\d*|bridge\d*)/i;

export function isVirtualOrVpnInterface(name) {
  if (!name) return true;
  return VIRTUAL_OR_VPN_IFACE_RE.test(String(name).trim());
}

export function normalizeIp(ip) {
  if (!ip || typeof ip !== 'string') return '';
  let value = ip.trim();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (value.toLowerCase().startsWith('::ffff:')) {
    const v4 = value.slice(7);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4)) return v4;
  }
  return value;
}

export function parseIpv4Octets(ip) {
  const norm = normalizeIp(ip);
  const parts = norm.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return nums;
}

export function isRfc1918Ipv4(ip) {
  const o = parseIpv4Octets(ip);
  if (!o) return false;
  if (o[0] === 10) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  if (o[0] === 192 && o[1] === 168) return true;
  return false;
}

export function isLoopbackIp(ip) {
  const norm = normalizeIp(ip).toLowerCase();
  if (!norm) return false;
  if (norm === '::1' || norm === 'localhost') return true;
  const o = parseIpv4Octets(norm);
  return Boolean(o && o[0] === 127);
}

/**
 * Private / LAN address check for SSH_CONNECTION classification:
 * RFC 1918 IPv4, IPv4 link-local (169.254.0.0/16), IPv6 ULA (fc00::/7), and IPv6 link-local (fe80::/10).
 */
export function isLanAddress(ip) {
  const norm = normalizeIp(ip).toLowerCase();
  if (!norm || isLoopbackIp(norm)) return false;
  const o = parseIpv4Octets(norm);
  if (o) {
    if (isRfc1918Ipv4(norm)) return true;
    if (o[0] === 169 && o[1] === 254) return true;
    return false;
  }
  if (norm.includes(':')) {
    // IPv6 ULA (fc00::/7 -> fc.. or fd..) or link-local (fe80::/10 -> fe80..febf)
    if (/^f[cd][0-9a-f]{2}:/.test(norm)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(norm)) return true;
  }
  return false;
}

export function isIpv4(ip) {
  return Boolean(parseIpv4Octets(ip));
}

export function isIpv6(ip) {
  const norm = normalizeIp(ip);
  return Boolean(norm && norm.includes(':'));
}

export function isWildcardHost(host) {
  return host === '0.0.0.0' || host === '::';
}

export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

export function formatUrlHost(host) {
  const norm = normalizeIp(host) || host;
  return norm.includes(':') ? `[${norm}]` : norm;
}

export function isWsl({ platform = process.platform, env = process.env, osRelease } = {}) {
  if (platform !== 'linux') return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  const rel = osRelease ?? os.release();
  if (/microsoft/i.test(rel)) return true;
  if (osRelease === undefined && existsSync('/proc/version')) {
    try {
      if (/microsoft/i.test(readFileSync('/proc/version', 'utf8'))) return true;
    } catch { /* ignore */ }
  }
  return false;
}

export function parseLinuxDefaultRouteInterface(routeTable) {
  if (!routeTable) return null;
  let best = null;
  for (const line of routeTable.split(/\r?\n/).slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 8) continue;
    const [iface, destination, , flagsHex, , , metricStr] = cols;
    if (destination !== '00000000') continue;
    const flags = parseInt(flagsHex, 16);
    // Require RTF_UP (0x1)
    if (!Number.isFinite(flags) || (flags & 1) === 0) continue;
    const metric = Number.isFinite(Number(metricStr)) ? Number(metricStr) : 999999;
    if (!best || metric < best.metric) {
      best = { iface, metric };
    }
  }
  return best?.iface || null;
}

export function parseDarwinDefaultRouteInterface(output) {
  const match = String(output || '').match(/^\s*interface:\s*(\S+)/m);
  return match?.[1] || null;
}

export function parseWindowsDefaultRouteIp(output) {
  let best = null;
  for (const line of String(output || '').split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 5 && cols[0] === '0.0.0.0' && cols[1] === '0.0.0.0') {
      const ifaceIp = cols[3];
      const metric = Number(cols[4]);
      if (parseIpv4Octets(ifaceIp)) {
        const m = Number.isFinite(metric) ? metric : 999999;
        if (!best || m < best.metric) best = { ip: ifaceIp, metric: m };
      }
    }
  }
  return best?.ip || null;
}

function detectDefaultRouteInterface({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'linux') {
    try {
      return parseLinuxDefaultRouteInterface(readFileSync('/proc/net/route', 'utf8'));
    } catch {
      return null;
    }
  }
  if (platform === 'darwin') {
    try {
      const out = execFileSync('/sbin/route', ['-n', 'get', 'default'], { env, encoding: 'utf8', timeout: 2_000 });
      return parseDarwinDefaultRouteInterface(out);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Find the single best private IPv4 on the machine's default-route network interface.
 * Returns null in WSL, when the default route is a virtual/VPN/Docker interface,
 * or when only public/loopback/link-local addresses exist.
 */
export function detectLanIpv4({
  platform = process.platform,
  env = process.env,
  osRelease,
  interfaces,
  defaultIface,
  windowsRouteOutput,
} = {}) {
  if (isWsl({ platform, env, osRelease })) return null;
  const ifaces = interfaces ?? os.networkInterfaces();

  if (platform === 'win32') {
    let targetIp = null;
    if (windowsRouteOutput !== undefined) {
      targetIp = parseWindowsDefaultRouteIp(windowsRouteOutput);
    } else {
      try {
        const out = execFileSync('route.exe', ['print', '-4', '0.0.0.0'], { env, encoding: 'utf8', timeout: 2_000 });
        targetIp = parseWindowsDefaultRouteIp(out);
      } catch { /* ignore */ }
    }
    if (!targetIp || !isRfc1918Ipv4(targetIp)) return null;
    for (const [name, addrs] of Object.entries(ifaces)) {
      if (isVirtualOrVpnInterface(name) || !Array.isArray(addrs)) continue;
      for (const addr of addrs) {
        if ((addr.family === 'IPv4' || addr.family === 4) && !addr.internal && addr.address === targetIp) {
          return targetIp;
        }
      }
    }
    return null;
  }

  const ifaceName = defaultIface !== undefined ? defaultIface : detectDefaultRouteInterface({ platform, env });
  if (!ifaceName || isVirtualOrVpnInterface(ifaceName)) return null;
  const entries = ifaces[ifaceName];
  if (!Array.isArray(entries)) return null;
  for (const addr of entries) {
    if ((addr.family === 'IPv4' || addr.family === 4) && !addr.internal && isRfc1918Ipv4(addr.address)) {
      return addr.address;
    }
  }
  return null;
}

export function parseSshConnection(env = process.env) {
  const raw = env?.SSH_CONNECTION;
  if (!raw || typeof raw !== 'string') return null;
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 4) return null;
  const clientIp = normalizeIp(parts[0]);
  const serverIp = normalizeIp(parts[2]);
  const serverPort = Number(parts[3]);
  if (!clientIp || !serverIp || !Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) {
    return null;
  }
  return { clientIp, serverIp, serverPort };
}

/**
 * Resolve which link layout to display for a running Gate instance:
 * - 'local-both': localhost + LAN IPv4
 * - 'local-only': localhost only (either no LAN IPv4, or bound to 127.0.0.1 / ::1 with loopbackOnly: true)
 * - 'specific-host': bound to a specific non-loopback address (only that address, no localhost)
 * - 'ssh-lan': SSH session on the same private network with Gate listening on all addresses
 * - 'ssh-far': Remote SSH session (public/NAT/loopback-only) -> SSH port-forward command + localhost link
 */
export function resolveLinkPresentation({
  host,
  port,
  token,
  env = process.env,
  platform = process.platform,
  lanIp,
  username,
  networkOptions,
}) {
  const makeLink = (h) => `http://${formatUrlHost(h)}:${port}/#token=${encodeURIComponent(token)}`;
  const hostUnknown = !host;
  const wildcard = !hostUnknown && isWildcardHost(host);
  const loopbackOnly = !hostUnknown && isLoopbackHost(host);
  const ssh = parseSshConnection(env);

  if (ssh) {
    const clientLan = isLanAddress(ssh.clientIp);
    const serverLan = isLanAddress(ssh.serverIp);
    const serverV4 = isIpv4(ssh.serverIp);
    const serverV6 = isIpv6(ssh.serverIp);

    if (!hostUnknown && clientLan && serverLan) {
      // Wildcard direct LAN link requires matching address family: 0.0.0.0 only listens on IPv4; :: listens on IPv6.
      if (host === '0.0.0.0' && serverV4) {
        return {
          mode: 'ssh-lan',
          primaryLink: makeLink(ssh.serverIp),
          secondaryLink: null,
          loopbackOnly: false,
        };
      }
      if (host === '::' && serverV6) {
        return {
          mode: 'ssh-lan',
          primaryLink: makeLink(ssh.serverIp),
          secondaryLink: null,
          loopbackOnly: false,
        };
      }
      if (!wildcard && !loopbackOnly && isLanAddress(host)) {
        const sameFamily = (isIpv4(host) && isIpv4(ssh.clientIp)) || (isIpv6(host) && isIpv6(ssh.clientIp));
        if (sameFamily) {
          return {
            mode: 'ssh-lan',
            primaryLink: makeLink(host),
            secondaryLink: null,
            loopbackOnly: false,
          };
        }
      }
    }

    // Remote / public / cloud NAT / loopback-only / unknown-host / address-family mismatch over SSH:
    // use SSH port forwarding so the link always works and tokens never traverse public HTTP.
    let sshTarget;
    if (isLoopbackIp(ssh.serverIp)) {
      sshTarget = '<this server>';
    } else if (!clientLan && serverLan) {
      // Cloud host behind NAT: SSH_CONNECTION has private server IP while client came from public IP.
      sshTarget = '<this server>';
    } else {
      sshTarget = ssh.serverIp;
    }

    let user = username || env.USER || env.LOGNAME || '';
    if (!user) {
      try { user = os.userInfo().username; } catch { user = 'user'; }
    }
    const portFlag = ssh.serverPort !== 22 ? `-p ${ssh.serverPort} ` : '';
    const forwardTargetHost = (!hostUnknown && !wildcard && !loopbackOnly) ? formatUrlHost(host) : 'localhost';
    // OpenSSH takes raw IPv6 addresses in user@host (square brackets are NOT stripped by ssh).
    const sshCommand = `ssh ${portFlag}-L ${port}:${forwardTargetHost}:${port} ${user}@${sshTarget}`;

    return {
      mode: 'ssh-far',
      sshCommand,
      primaryLink: makeLink('localhost'),
      secondaryLink: null,
      loopbackOnly,
    };
  }

  // Local machine (no SSH_CONNECTION)
  if (hostUnknown) {
    // Legacy running record without a recorded listen host: only localhost is confirmed reachable.
    return {
      mode: 'local-only',
      primaryLink: makeLink('localhost'),
      secondaryLink: null,
      loopbackOnly: false,
    };
  }

  if (loopbackOnly) {
    return {
      mode: 'local-only',
      primaryLink: makeLink('localhost'),
      secondaryLink: null,
      loopbackOnly: true,
    };
  }

  if (!wildcard) {
    if (!isLanAddress(host) && !isLoopbackIp(host)) {
      return {
        mode: 'specific-public',
        primaryLink: `http://${formatUrlHost(host)}:${port}`,
        secondaryLink: null,
        loopbackOnly: false,
        publicNoToken: true,
      };
    }
    return {
      mode: 'specific-host',
      primaryLink: makeLink(host),
      secondaryLink: null,
      loopbackOnly: false,
    };
  }

  const resolvedLan = lanIp !== undefined ? lanIp : detectLanIpv4({ platform, env, ...networkOptions });
  if (resolvedLan && isRfc1918Ipv4(resolvedLan)) {
    return {
      mode: 'local-both',
      primaryLink: makeLink('localhost'),
      secondaryLink: makeLink(resolvedLan),
      loopbackOnly: false,
    };
  }

  return {
    mode: 'local-only',
    primaryLink: makeLink('localhost'),
    secondaryLink: null,
    loopbackOnly: false,
  };
}
