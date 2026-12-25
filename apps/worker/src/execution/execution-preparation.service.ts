import { Injectable, Logger } from '@nestjs/common';
import { Execution } from '@prisma/client';
import { K6_EXECUTOR_TYPE } from './executor.interface';
import { computeSnapshotHash } from '../../../api/src/execution/snapshot-hash';

class PreparationError extends Error {
  constructor(public readonly failureCode: string, message: string) {
    super(message);
    this.name = 'PreparationError';
  }
}

function sanitizeFailureMessage(message: string): string {
  return message.replace(/[^\w\s.:-]/g, '').slice(0, 1000);
}

@Injectable()
export class ExecutionPreparationService {
  private readonly logger = new Logger(ExecutionPreparationService.name);

  /**
   * Validate the immutable execution snapshot before any workload is dispatched.
   * Keeps secrets out of logs and error messages.
   */
  async prepare(execution: Execution): Promise<void> {
    const snapshot = (execution as any).snapshot as Record<string, unknown> | undefined;

    // Verify the snapshot is present and is an object.
    if (!snapshot || typeof snapshot !== 'object') {
      throw new PreparationError('missing_snapshot', 'Execution snapshot is missing');
    }

    // Verify required top-level snapshot fields.
    if (!snapshot['organizationId'] || !snapshot['projectId']) {
      throw new PreparationError('missing_ownership_fields', 'Snapshot missing organizationId or projectId');
    }

    if (!snapshot['script']) {
      throw new PreparationError('missing_script', 'Snapshot missing script reference');
    }

    const script = snapshot['script'] as Record<string, unknown> | undefined;
    if (!script || typeof script !== 'object') {
      throw new PreparationError('invalid_script', 'Snapshot script is invalid');
    }

    // Verify the script content hash is consistent between the execution record
    // and the immutable snapshot (defends against snapshot tampering).
    const snapshotContentHash = script['contentHash'] as string | undefined;
    if (!snapshotContentHash) {
      throw new PreparationError('missing_script_content_hash', 'Snapshot missing script contentHash');
    }
    if (execution.scriptContentHash !== snapshotContentHash) {
      throw new PreparationError('script_content_hash_mismatch', 'Execution scriptContentHash does not match snapshot');
    }

    // Verify snapshot integrity via snapshotHash using canonical JSON key order
    // (PostgreSQL reorders JSON keys on storage, so a non-canonical hash would
    // never match a value read back from the database).
    const snapshotHash = computeSnapshotHash(snapshot);
    if (execution.snapshotHash !== snapshotHash) {
      throw new PreparationError('snapshot_integrity_check_failed', 'Execution snapshotHash does not match recomputed hash');
    }

    // Validate executor type and version.
    const executor = snapshot['executor'] as Record<string, unknown> | undefined;
    if (!executor || typeof executor !== 'object') {
      throw new PreparationError('missing_executor', 'Snapshot missing executor');
    }
    const executorType = executor['type'] as string | undefined;
    if (executorType !== K6_EXECUTOR_TYPE) {
      throw new PreparationError('unsupported_executor_type', `Unsupported executor type: ${executorType ?? 'undefined'}`);
    }
    if (!executor['version']) {
      throw new PreparationError('missing_executor_version', 'Snapshot missing executor version');
    }

    this.logger.debug('Execution preparation validated', {
      executionId: execution.id,
      executorType,
      scriptVersion: snapshot['scriptVersion'],
    });
  }
}
