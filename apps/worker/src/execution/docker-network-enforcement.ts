import { Injectable, Logger } from '@nestjs/common';
import Docker from 'dockerode';

export interface DockerNetworkBoundary {
  success: boolean;
  networkName?: string;
  networkId?: string;
  error?: string;
}

interface NetworkValidationResult {
  valid: boolean;
  reason?: string;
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
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const network = await this.docker.createNetwork({
          Name: networkName,
          Internal: true,
          EnableIPv6: false,
          CheckDuplicate: true,
          Driver: 'bridge',
          IPAM: {
            Driver: 'default',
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
        const msg = String(err);
        // Network might already exist: validate identity before reuse
        if (/already exists/i.test(msg)) {
          try {
            const existing = await this.docker.getNetwork(networkName);
            const info = await existing.inspect();
            const validation = this.validateExistingNetwork(info, executionId, attemptNumber);
            if (!validation.valid) {
              this.logger.error('Existing network identity mismatch; not reusing', {
                executionId,
                attemptNumber,
                reason: validation.reason,
                networkName,
              });
              return { success: false, error: `Network identity mismatch: ${validation.reason}` };
            }
            return { success: true, networkName, networkId: existing.id };
          } catch {
            return { success: false, error: `Failed to create execution network: ${msg}` };
          }
        }
        // IPAM/subnet conflict: rollback any partial owned network, then retry
        if (/pool overlaps|subnet.*conflict|ipam/i.test(msg) && attempt < maxAttempts - 1) {
          this.logger.warn('IPAM conflict, rolling back and retrying', { executionId, attempt });
          const rollbackOk = await this.rollbackPartialNetwork(networkName, executionId, attemptNumber);
          if (!rollbackOk.ok) {
            return {
              success: false,
              error: `Network creation failed: ${msg}; rollback failed: ${rollbackOk.error}`,
            };
          }
          continue;
        }
        // Any other error: attempt rollback of owned partial network, then fail
        const rollbackOk = await this.rollbackPartialNetwork(networkName, executionId, attemptNumber);
        if (!rollbackOk.ok) {
          this.logger.error('Rollback failed after creation error', {
            executionId,
            error: msg,
            rollbackError: rollbackOk.error,
          });
        }
        return { success: false, error: `Failed to create execution network: ${msg}` };
      }
    }
    return { success: false, error: 'Failed to create execution network: exhausted retries' };
  }

  private validateExistingNetwork(info: any, executionId: string, attemptNumber: number): NetworkValidationResult {
    const labels = info.Labels || {};
    if (labels['pe-hub.executionId'] !== executionId) {
      return { valid: false, reason: 'executionId mismatch' };
    }
    if (labels['pe-hub.attemptNumber'] !== String(attemptNumber)) {
      return { valid: false, reason: 'attemptNumber mismatch' };
    }
    if (labels['pe-hub.networkType'] !== 'execution-internal') {
      return { valid: false, reason: 'networkType mismatch' };
    }
    if (!labels['pe-hub.executionId'] || !labels['pe-hub.attemptNumber']) {
      return { valid: false, reason: 'missing ownership labels' };
    }
    if (info.Internal !== true) {
      return { valid: false, reason: 'network not internal' };
    }
    return { valid: true };
  }

  private async rollbackPartialNetwork(networkName: string, executionId: string, attemptNumber: number): Promise<{ ok: boolean; error?: string }> {
    try {
      const network = this.docker.getNetwork(networkName);
      const info = await network.inspect();
      const labels = info.Labels || {};
      // Only delete if positively owned by this execution and attempt
      if (labels['pe-hub.executionId'] !== executionId) return { ok: true }; // not ours, leave it
      if (labels['pe-hub.attemptNumber'] !== String(attemptNumber)) return { ok: true }; // not ours
      if (labels['pe-hub.networkType'] !== 'execution-internal') return { ok: true }; // not ours
      try {
        await network.remove();
        this.logger.log(`Rolled back partial network: ${networkName}`);
        return { ok: true };
      } catch (err) {
        const msg = String(err);
        if (/not found|404|no such/i.test(msg)) {
          // Already gone: idempotent success
          return { ok: true };
        }
        this.logger.error('Rollback failed', { networkName, error: msg });
        return { ok: false, error: msg };
      }
    } catch (err) {
      const msg = String(err);
      if (/not found|404|no such/i.test(msg)) {
        return { ok: true }; // already gone
      }
      // Inspect failed; preserve network (do not delete unverified)
      this.logger.error('Could not inspect network for rollback; preserving it', { networkName, error: msg });
      return { ok: true };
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
