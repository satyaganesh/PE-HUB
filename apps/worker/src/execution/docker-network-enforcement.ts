import { Injectable, Logger } from '@nestjs/common';
import Docker from 'dockerode';

export interface DockerNetworkBoundary {
  success: boolean;
  networkName?: string;
  networkId?: string;
  error?: string;
}

@Injectable()
export class DockerNetworkEnforcement {
  private readonly logger = new Logger(DockerNetworkEnforcement.name);
  private readonly docker: Docker;

  constructor() {
    const dockerSocket = process.platform === 'win32'
      ? '\\\\.\\pipe\\dockerDesktopLinuxEngine'
      : '/var/run/docker.sock';
    this.docker = new Docker({ socketPath: dockerSocket });
  }

  async createExecutionNetwork(executionId: string, attemptNumber: number = 1): Promise<DockerNetworkBoundary> {
    const networkName = `pehub-exec-${executionId}`;
    try {
      const network = await this.docker.createNetwork({
        Name: networkName,
        Internal: true,
        EnableIPv6: false,
        CheckDuplicate: true,
        Driver: 'bridge',
        IPAM: {
          Driver: 'default',
          Config: [{ Subnet: '172.30.0.0/24', Gateway: '172.30.0.1' }],
        },
        Labels: {
          'pe-hub.executionId': executionId,
          'pe-hub.networkType': 'execution-internal',
          'pe-hub.attemptNumber': String(attemptNumber),
        },
      });
      this.logger.log(`Created internal execution network: ${networkName} (${network.id})`);
      return { success: true, networkName, networkId: network.id };
    } catch (err) {
      // Network might already exist
      try {
        const existing = await this.docker.getNetwork(networkName);
        return { success: true, networkName, networkId: existing.id };
      } catch {
        return { success: false, error: `Failed to create execution network: ${String(err)}` };
      }
    }
  }

  async destroyExecutionNetwork(executionId: string): Promise<void> {
    const networkName = `pehub-exec-${executionId}`;
    try {
      const network = this.docker.getNetwork(networkName);
      await network.remove();
      this.logger.log(`Destroyed execution network: ${networkName}`);
    } catch {
      // Idempotent: ignore if already removed
    }
  }

  async verifyNetworkIsolation(executionId: string): Promise<boolean> {
    const networkName = `pehub-exec-${executionId}`;
    try {
      const network = this.docker.getNetwork(networkName);
      const info = await network.inspect();
      return info.Internal === true;
    } catch {
      return false;
    }
  }
}
