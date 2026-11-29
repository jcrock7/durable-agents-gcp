// The SandboxK8s calls on @kubernetes/client-node. In the cluster it authenticates as the
// mcp-sandbox-runner ServiceAccount, whose Role allows Jobs, pods and pod logs in `sandbox` only.
import { BatchV1Api, CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import type { SandboxK8s } from "./runner.js";

const status = (error: unknown) => (typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined);

export function kubernetesSandboxK8s(kc?: KubeConfig): SandboxK8s {
  const config = kc ?? defaultConfig();
  const batch = config.makeApiClient(BatchV1Api);
  const core = config.makeApiClient(CoreV1Api);
  return {
    async createJob(namespace, body) {
      try {
        await batch.createNamespacedJob({ namespace, body });
        return "created";
      } catch (error) {
        if (status(error) === 409) return "exists";
        throw error;
      }
    },
    async readJob(namespace, name) {
      try {
        return await batch.readNamespacedJob({ namespace, name });
      } catch (error) {
        if (status(error) === 404) return null;
        throw error;
      }
    },
    async listPods(namespace, controllerUid) {
      const list = await core.listNamespacedPod({ namespace, labelSelector: `batch.kubernetes.io/controller-uid=${controllerUid}` });
      return list.items;
    },
    async readLog(namespace, name, container) {
      try {
        // The kubelet rotates container logs (10 MiB by default), which bounds what comes back.
        const text = await core.readNamespacedPodLog({ namespace, name, container, tailLines: 10_000 });
        return Buffer.from(typeof text === "string" ? text : String(text ?? ""), "utf8");
      } catch (error) {
        if (status(error) === 400 || status(error) === 404) return Buffer.alloc(0); // container never ran, or pod gone
        throw error;
      }
    },
    async deleteJob(namespace, name) {
      try {
        await batch.deleteNamespacedJob({ namespace, name, propagationPolicy: "Background" });
      } catch (error) {
        if (status(error) !== 404) throw error;
      }
    },
  };
}

function defaultConfig(): KubeConfig {
  const kc = new KubeConfig();
  kc.loadFromDefault(); // in-cluster ServiceAccount when running as a pod, else ~/.kube/config
  return kc;
}
