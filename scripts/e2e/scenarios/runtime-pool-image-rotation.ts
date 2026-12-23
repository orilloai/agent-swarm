import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";

type PodBody = {
  metadata: { name: string; labels: Record<string, string> };
  spec: { containers: { name: string; image: string; env: { name: string; value: string }[] }[] };
};

/** A loopback Kubernetes API for one namespace that records the pods the SUT creates and deletes. */
function fakeKubernetes() {
  const pods = new Map<string, PodBody>();
  const created: PodBody[] = [];
  const deleted: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const name = decodeURIComponent(new URL(req.url).pathname.split("/pods/")[1] ?? "");
      if (req.method === "POST") {
        const body = (await req.json()) as PodBody;
        created.push(body);
        const pod = { ...body, metadata: { ...body.metadata, uid: crypto.randomUUID() } };
        pods.set(body.metadata.name, pod);
        return Response.json(pod);
      }
      if (req.method === "DELETE") {
        pods.delete(name);
        deleted.push(name);
        return Response.json({});
      }
      if (name) {
        const pod = pods.get(name);
        return pod
          ? Response.json({ ...pod, status: { phase: "Running" } })
          : Response.json({}, { status: 404 });
      }
      return Response.json({ items: [...pods.values()], metadata: {} });
    },
  });
  return { server, created, deleted };
}

const worker = (pod: PodBody) => pod.spec.containers.find((c) => c.name === "worker");

/**
 * An always-on pool (lifecycle idle, minRuntimes 1) keeps its runtime between tasks, so a new
 * image reached it only when that runtime happened to stop. A runtime records the image it was
 * started from; once its pool's image changes, the supervisor drains it and, while it is idle,
 * replaces it with one started from the new image.
 */
export const runtimePoolImageRotation: Scenario = {
  name: "runtime-pool-image-rotation",
  order: 673,
  groups: ["runtime-pools"],
  async run(ctx) {
    const kubernetes = fakeKubernetes();
    try {
      const sut = await ctx.startFixtureSut("base-db", {
        RUNTIME_POOLS_ENABLED: "true",
        MULTI_RUNTIME_ENABLED: "true",
        RUNTIME_SUPERVISOR_INTERVAL_MS: "500",
      });
      const { api } = sut;
      try {
        const controller = await api("POST", "/api/runtime-controllers", {
          body: {
            name: `e2e-k8s-image-${ctx.nonce}`,
            kind: "k8s",
            placement: "builtin",
            config: {
              K8S_API_URL: kubernetes.server.url.origin,
              K8S_NAMESPACE: "e2e",
              WORKER_API_URL: sut.baseUrl,
            },
            secretConfig: { K8S_TOKEN: crypto.randomUUID() },
          },
        });
        expectStatus(controller, [200], "create Kubernetes controller");
        const controllerId = String(asRecord(asRecord(controller.json).controller).id);
        const created = await api("POST", "/api/runtime-pools", {
          body: {
            name: `e2e-always-on-${ctx.nonce}`,
            kind: "k8s",
            placements: [controllerId],
            image: "e2e-image-a",
            lifecycle: "idle",
            minRuntimes: 1,
            maxRuntimes: 1,
          },
        });
        expectStatus(created, [200], "create an always-on pool");
        const poolId = String(asRecord(asRecord(created.json).pool).id);
        const agent = await api("POST", `/api/runtime-pools/${poolId}/agents`, {
          body: { name: `e2e-always-on-${ctx.nonce}`, maxTasks: 1 },
        });
        expectStatus(agent, [200], "create the pool's agent");

        const podOn = (image: string) => kubernetes.created.find((p) => worker(p)?.image === image);
        expect(
          await pollUntil(() => !!podOn("e2e-image-a"), 30_000, 100),
          "The supervisor did not start the always-on runtime",
        );
        const first = podOn("e2e-image-a")!;
        const env = (key: string) =>
          asString(worker(first)?.env.find((v) => v.name === key)?.value, key);
        const registered = await api("POST", "/api/agents", {
          apiKey: env("API_KEY"),
          agentId: env("AGENT_ID"),
          body: {
            name: `e2e-always-on-${ctx.nonce}`,
            role: env("AGENT_ROLE"),
            isLead: false,
            maxTasks: Number(env("MAX_CONCURRENT_TASKS")),
            provider: env("HARNESS_PROVIDER"),
            harness_provider: env("HARNESS_PROVIDER"),
            runtimeInstanceId: env("SWARM_RUNTIME_INSTANCE_ID"),
          },
        });
        expectStatus(registered, [200], "register the runtime from its pod");

        // Unchanged, the registered runtime stays: no second pod while the image is the same.
        await Bun.sleep(2_000);
        expect(
          kubernetes.created.length === 1 && kubernetes.deleted.length === 0,
          `An unchanged pool replaced its runtime: ${kubernetes.created.length} created, ${kubernetes.deleted.length} deleted`,
        );

        const moved = await api("PATCH", `/api/runtime-pools/${poolId}`, {
          body: { image: "e2e-image-b" },
        });
        expectStatus(moved, [200], "move the pool to a new image");
        expect(
          await pollUntil(() => !!podOn("e2e-image-b"), 30_000, 100),
          "The supervisor did not start a runtime from the pool's new image",
        );
        expect(
          kubernetes.deleted.includes(first.metadata.name),
          "The runtime on the old image was not stopped",
        );
        expect(
          kubernetes.created.filter((p) => worker(p)?.image === "e2e-image-a").length === 1,
          "The supervisor started another runtime from the old image",
        );
      } finally {
        await sut.stop();
      }
    } finally {
      kubernetes.server.stop(true);
    }
  },
};
