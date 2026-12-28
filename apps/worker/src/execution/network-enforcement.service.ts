import { Injectable, Logger } from '@nestjs/common';

export interface ExecutionNetworkPolicy {
  executionId: string;
  proxyIp: string;
  proxyPort: number;
  approvedDestinations: { hostname: string; port: number }[];
}

export interface NetworkBoundaryResult {
  success: boolean;
  namespaceName?: string;
  vethHost?: string;
  vethContainer?: string;
  error?: string;
}

export interface CommandRunner {
  run(command: string, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

@Injectable()
export class NetworkEnforcementService {
  private readonly logger = new Logger(NetworkEnforcementService.name);

  constructor(private readonly commandRunner: CommandRunner) {}

  isPlatformSupported(): boolean {
    return process.platform === 'linux';
  }

  async createExecutionNetwork(policy: ExecutionNetworkPolicy): Promise<NetworkBoundaryResult> {
    if (!this.isPlatformSupported()) {
      return {
        success: false,
        error: 'Network enforcement is only supported on Linux. Windows development mode does not provide real enforcement.',
      };
    }

    const namespaceName = `pehub-exec-${policy.executionId}`;
    let vethHost = '';
    let vethContainer: string;
    try {
      // Create network namespace
      const createResult = await this.commandRunner.run('ip', ['netns', 'add', namespaceName]);
      if (createResult.exitCode !== 0) {
        return { success: false, error: `Failed to create namespace: ${createResult.stderr}` };
      }

      // Create veth pair
      vethHost = `veth-${policy.executionId.slice(0, 8)}-h`;
      vethContainer = `veth-${policy.executionId.slice(0, 8)}-c`;
      const vethResult = await this.commandRunner.run('ip', ['link', 'add', vethHost, 'type', 'veth', 'peer', 'name', vethContainer]);
      if (vethResult.exitCode !== 0) {
        await this.cleanupNamespace(namespaceName);
        return { success: false, error: `Failed to create veth pair: ${vethResult.stderr}` };
      }

      // Move container veth into namespace
      const moveResult = await this.commandRunner.run('ip', ['link', 'set', vethContainer, 'netns', namespaceName]);
      if (moveResult.exitCode !== 0) {
        await this.cleanupPartial(namespaceName, vethHost, vethContainer);
        return { success: false, error: `Failed to move veth to namespace: ${moveResult.stderr}` };
      }

      // Bring up interfaces
      await this.commandRunner.run('ip', ['link', 'set', vethHost, 'up']);
      await this.commandRunner.run('ip', ['netns', 'exec', namespaceName, 'ip', 'link', 'set', vethContainer, 'up']);
      await this.commandRunner.run('ip', ['netns', 'exec', namespaceName, 'ip', 'link', 'set', 'lo', 'up']);

      // Assign IP addresses
      await this.commandRunner.run('ip', ['addr', 'add', '10.200.1.1/24', 'dev', vethHost]);
      await this.commandRunner.run('ip', ['netns', 'exec', namespaceName, 'ip', 'addr', 'add', '10.200.1.2/24', 'dev', vethContainer]);
      await this.commandRunner.run('ip', ['netns', 'exec', namespaceName, 'ip', 'route', 'add', 'default', 'via', '10.200.1.1']);

      // Install firewall rules
      const firewallResult = await this.installFirewallRules(namespaceName, policy);
      if (!firewallResult) {
        await this.cleanupPartial(namespaceName, vethHost, vethContainer);
        return { success: false, error: 'Failed to install firewall rules' };
      }

      this.logger.log(`Network boundary created for execution ${policy.executionId}: namespace=${namespaceName}`);
      return { success: true, namespaceName, vethHost, vethContainer };
    } catch (error) {
      await this.cleanupPartial(namespaceName, vethHost, '');
      return { success: false, error: `Network enforcement setup failed: ${error}` };
    }
  }

  private async installFirewallRules(namespaceName: string, policy: ExecutionNetworkPolicy): Promise<boolean> {
    const proxyIp = policy.proxyIp;
    const proxyPort = policy.proxyPort.toString();

    // IPv4 rules
    const ipv4Rules = [
      // Allow loopback
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-A', 'OUTPUT', '-o', 'lo', '-j', 'ACCEPT'],
      // Allow established connections
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-A', 'OUTPUT', '-m', 'state', '--state', 'ESTABLISHED,RELATED', '-j', 'ACCEPT'],
      // Allow proxy connection only
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-A', 'OUTPUT', '-d', proxyIp, '-p', 'tcp', '--dport', proxyPort, '-j', 'ACCEPT'],
      // Block metadata endpoints
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-A', 'OUTPUT', '-d', '169.254.169.254', '-j', 'DROP'],
      // Block private ranges
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-A', 'OUTPUT', '-d', '10.0.0.0/8', '-j', 'DROP'],
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-A', 'OUTPUT', '-d', '172.16.0.0/12', '-j', 'DROP'],
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-A', 'OUTPUT', '-d', '192.168.0.0/16', '-j', 'DROP'],
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-A', 'OUTPUT', '-d', '127.0.0.0/8', '-j', 'DROP'],
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-A', 'OUTPUT', '-d', '169.254.0.0/16', '-j', 'DROP'],
      // Default deny
      ['ip', 'netns', 'exec', namespaceName, 'iptables', '-P', 'OUTPUT', 'DROP'],
    ];

    for (const rule of ipv4Rules) {
      const result = await this.commandRunner.run(rule[0], rule.slice(1));
      if (result.exitCode !== 0) {
        this.logger.error(`IPv4 firewall rule failed: ${rule.join(' ')} - ${result.stderr}`);
        return false;
      }
    }

    // IPv6 rules
    const ipv6Rules = [
      ['ip', 'netns', 'exec', namespaceName, 'ip6tables', '-A', 'OUTPUT', '-o', 'lo', '-j', 'ACCEPT'],
      ['ip', 'netns', 'exec', namespaceName, 'ip6tables', '-A', 'OUTPUT', '-m', 'state', '--state', 'ESTABLISHED,RELATED', '-j', 'ACCEPT'],
      ['ip', 'netns', 'exec', namespaceName, 'ip6tables', '-A', 'OUTPUT', '-d', '::1', '-j', 'DROP'],
      ['ip', 'netns', 'exec', namespaceName, 'ip6tables', '-A', 'OUTPUT', '-d', 'fe80::/10', '-j', 'DROP'],
      ['ip', 'netns', 'exec', namespaceName, 'ip6tables', '-A', 'OUTPUT', '-d', 'fc00::/7', '-j', 'DROP'],
      ['ip', 'netns', 'exec', namespaceName, 'ip6tables', '-P', 'OUTPUT', 'DROP'],
    ];

    for (const rule of ipv6Rules) {
      const result = await this.commandRunner.run(rule[0], rule.slice(1));
      if (result.exitCode !== 0) {
        this.logger.error(`IPv6 firewall rule failed: ${rule.join(' ')} - ${result.stderr}`);
        return false;
      }
    }

    return true;
  }

  async destroyExecutionNetwork(executionId: string): Promise<void> {
    const namespaceName = `pehub-exec-${executionId}`;
    const vethHost = `veth-${executionId.slice(0, 8)}-h`;

    // Idempotent cleanup
    await this.commandRunner.run('ip', ['link', 'del', vethHost]).catch(() => {});
    await this.commandRunner.run('ip', ['netns', 'del', namespaceName]).catch(() => {});
    this.logger.log(`Network boundary destroyed for execution ${executionId}`);
  }

  private async cleanupNamespace(namespaceName: string): Promise<void> {
    await this.commandRunner.run('ip', ['netns', 'del', namespaceName]).catch(() => {});
  }

  private async cleanupPartial(namespaceName: string, vethHost: string, vethContainer: string): Promise<void> {
    if (vethHost) {
      await this.commandRunner.run('ip', ['link', 'del', vethHost]).catch(() => {});
    }
    await this.cleanupNamespace(namespaceName);
  }

  async verifyNetworkPolicy(executionId: string): Promise<boolean> {
    if (!this.isPlatformSupported()) {
      return false;
    }
    const namespaceName = `pehub-exec-${executionId}`;
    const result = await this.commandRunner.run('ip', ['netns', 'list']);
    return result.stdout.includes(namespaceName);
  }
}
