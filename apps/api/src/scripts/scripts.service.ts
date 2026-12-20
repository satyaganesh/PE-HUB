import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TenantAuthorizationService } from '../tenant/tenant-authorization.service';

@Injectable()
export class ScriptsService {
  constructor(private prisma: PrismaService, private tenant: TenantAuthorizationService) {}

  generateK6(transactions: { method: string; url: string }[], workload: { modelType: string; virtualUsers?: number; arrivalRate?: number } = { modelType: 'closed' }) {
    const requests = transactions.map((t, i) => `  http.${t.method.toLowerCase()}('${t.url}');`).join('\n');
    const executor = workload.modelType === 'open'
      ? `scenarios: { load: { executor: 'constant-arrival-rate', rate: ${workload.arrivalRate ?? 10}, timeUnit: '1s', duration: '1m', preAllocatedVUs: 10, maxVUs: 50 } }`
      : `scenarios: { load: { executor: 'ramping-vus', startVUs: 0, stages: [{ duration: '1m', target: ${workload.virtualUsers ?? 10 } }] } }`;
    return `import http from 'k6/http';
import { check } from 'k6';

export const options = {
  ${executor},
  thresholds: { http_req_duration: ['p(95)<500'] },
};

export default function () {
${requests}
}
`;
  }

  async save(userId: string, projectId: string, name: string, content: string) {
    const { project } = await this.tenant.authorizeProject(userId, projectId);
    return this.prisma.testScript.create({ data: { projectId: project.id, name, content } });
  }
}
