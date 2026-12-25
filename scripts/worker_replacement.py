"""Verify the provider identity transition before accepting a replacement worker."""


import json
from pathlib import Path

CONTRACT = json.loads((Path(__file__).resolve().parents[1] / "infra/contract.json").read_text())


def verify_replacement(foundation, pool, old_instance, active_instances, active_clusters):
    old_id = foundation["workerInstanceId"]
    pool_id = foundation["nodePoolId"]
    cluster_id = foundation["clusterId"]
    if old_instance.get("id") != old_id or old_instance.get("lifecycle_state") != "TERMINATED":
        raise ValueError("The original worker must be confirmed terminated by OCI")
    if len(active_instances) != 1 or len(active_clusters) != 1:
        raise ValueError("Replacement requires exactly one active instance and cluster")
    worker = active_instances[0]
    cluster = active_clusters[0]
    nodes = pool.get("nodes")
    # OCI keeps the terminated original listed as DELETED for a while after replacement.
    if type(nodes) is list:
        nodes = [node for node in nodes
                 if not (type(node) is dict and node.get("id") == old_id
                         and node.get("lifecycle_state") == "DELETED")]
    if (
        not isinstance(worker.get("id"), str)
        or not worker["id"]
        or worker["id"] == old_id
        or worker.get("lifecycle_state") != "RUNNING"
        or not worker.get("compartment_id")
        or worker.get("compartment_id") != cluster.get("compartment_id")
        or not worker.get("availability_domain")
        or pool.get("id") != pool_id
        or pool.get("cluster_id") != cluster_id
        or pool.get("compartment_id") != worker.get("compartment_id")
        or pool.get("lifecycle_state") != "ACTIVE"
        or cluster.get("id") != cluster_id
        or cluster.get("type") != CONTRACT["oke"]["type"]
        or cluster.get("lifecycle_state") != "ACTIVE"
        or not isinstance(pool.get("kubernetes_version"), str)
        or not pool["kubernetes_version"]
        or type(nodes) is not list
        or len(nodes) != 1
        or type(nodes[0]) is not dict
        or nodes[0].get("id") != worker.get("id")
        or nodes[0].get("node_pool_id") != pool_id
        or nodes[0].get("lifecycle_state") != "ACTIVE"
        or nodes[0].get("availability_domain") != worker.get("availability_domain")
        or nodes[0].get("kubernetes_version") != pool.get("kubernetes_version")
        or pool.get("kubernetes_version") != cluster.get("kubernetes_version")
    ):
        raise ValueError("The replacement is not the active worker of the reviewed Basic cluster")
    return worker
