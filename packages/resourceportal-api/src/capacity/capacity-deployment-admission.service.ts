import { Injectable } from "@nestjs/common";
import { DeploymentPhase, DeploymentStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { assertExecutionLeaseCurrent, lockDeploymentExecution } from "../internal/deployment-execution-lease";
import {
  CapacityPreflightService,
  type CapacityDeploymentSnapshot,
} from "./capacity-preflight.service";

type DeploymentForAdmission = {
  id: string;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
};

@Injectable()
export class CapacityDeploymentAdmissionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly preflight: CapacityPreflightService,
  ) {}

  admitAndAdvance(
    deployment: DeploymentForAdmission,
    snapshot: CapacityDeploymentSnapshot,
    message?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const admission = await this.preflight.admitDeployment(tx, snapshot);
      if (!admission.success) {
        return admission;
      }

      const executionLease = await lockDeploymentExecution(tx, deployment.id, deployment.leaseOwner);
      const next = await tx.appGroupDeployment.update({
        where: { id: deployment.id, leaseOwner: deployment.leaseOwner, leaseExpiresAt: { gt: executionLease.now }, status: DeploymentStatus.Deploying, phase: DeploymentPhase.Validating },
        data: {
          phase: DeploymentPhase.PreparingArtifacts,
          status: DeploymentStatus.Deploying,
          heartbeatAt: new Date(),
        },
      });

      await tx.deploymentEvent.create({
        data: {
          deploymentId: deployment.id,
          phase: DeploymentPhase.PreparingArtifacts,
          level: "Info",
          message: message ?? "Deployment advanced to PreparingArtifacts",
        },
      });

      await assertExecutionLeaseCurrent(tx, executionLease);
      return {
        success: true as const,
        deployment: next,
        demand: admission.demand,
        occupied: admission.occupied,
        supply: admission.supply,
      };
    });
  }
}
