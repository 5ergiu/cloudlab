"""Read-only tenancy-wide allocation/usage audit with the admin session (the runtime recovery gate).

Run with the Cloudlab OCI Python environment after a normal admin sign-in.
Allows at most the one approved NLB.
"""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sys

from worker_replacement import CONTRACT, verify_replacement

if sys.argv[1:] not in ([], ["--replacement"]):
    sys.exit("Use runtime:audit [--replacement]")
replacement = sys.argv[1:] == ["--replacement"]

try:
    import oci
except ModuleNotFoundError as error:
    if error.name != "oci":
        raise
    sys.exit("Cloudlab OCI SDK is missing. See docs/operations.md#local-toolchain.")

os.umask(0o077)
private = Path.home() / ".config/cloudlab-example"
settings = json.loads((private / "settings.json").read_text())
foundation = json.loads((private / "foundation-review.json").read_text())
now = datetime.now(timezone.utc)
directory = Path.home() / ".local/share/cloudlab-operations" / ("production-audit-" + now.strftime("%Y%m%dT%H%M%S"))
directory.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
directory.mkdir(mode=0o700)
sources = []

def save(name, data):
    encoded = json.dumps(oci.util.to_dict(data), sort_keys=True, default=str).encode()
    path = directory / (name + ".json")
    path.write_bytes(encoded)
    path.chmod(0o600)
    sources.append({"file": str(path), "sha256": hashlib.sha256(encoded).hexdigest()})
    return data

def listing(name, method, *args, **kwargs):
    return save(name, oci.pagination.list_call_get_all_results(method, *args, **kwargs).data)

try:
    config = oci.config.from_file(profile_name=settings["oci"]["adminProfile"])
    if config["tenancy"] != settings["oci"]["tenancyOcid"]:
        sys.exit("Administrative tenancy does not match reviewed settings")
    signer = oci.auth.signers.SecurityTokenSigner(
        Path(config["security_token_file"]).read_text(),
        oci.signer.load_private_key_from_file(config["key_file"]),
    )
    options = {"signer": signer, "timeout": (5, 20)}
    identity = oci.identity.IdentityClient(config, **options)
    tenancy = config["tenancy"]
    regions = listing("regions", identity.list_region_subscriptions, tenancy)
    compartments = listing("compartments", identity.list_compartments, tenancy,
                           compartment_id_in_subtree=True, access_level="ANY")
    active_compartments = [tenancy] + [c.id for c in compartments if c.lifecycle_state == "ACTIVE"]
    if len(active_compartments) > 20 or len(regions) > 8:
        sys.exit("Unexpected allocation audit scope; review required")
    inventory = {}
    for region in regions:
        if region.status != "READY":
            sys.exit("Unready subscribed region requires review")
        regional = {**config, "region": region.region_name}
        compute = oci.core.ComputeClient(regional, **options)
        block = oci.core.BlockstorageClient(regional, **options)
        network = oci.core.VirtualNetworkClient(regional, **options)
        clusters = oci.container_engine.ContainerEngineClient(regional, **options)
        nlb = oci.network_load_balancer.NetworkLoadBalancerClient(regional, **options)
        lb = oci.load_balancer.LoadBalancerClient(regional, **options)
        objects = oci.object_storage.ObjectStorageClient(regional, **options)
        namespace = objects.get_namespace(compartment_id=tenancy).data
        ads = listing(region.region_name + "-ads", identity.list_availability_domains, tenancy)
        methods = {
            "instances": compute.list_instances,
            "volumes": block.list_volumes,
            "volume-backups": block.list_volume_backups,
            "boot-backups": block.list_boot_volume_backups,
            "clusters": clusters.list_clusters,
            "nlbs": nlb.list_network_load_balancers,
            "lbs": lb.list_load_balancers,
            "vcns": network.list_vcns,
            "nat-gateways": network.list_nat_gateways,
            "internet-gateways": network.list_internet_gateways,
            "service-gateways": network.list_service_gateways,
        }
        for index, compartment in enumerate(active_compartments):
            prefix = f"{region.region_name}-c{index}"
            for name, method in methods.items():
                rows = listing(prefix + "-" + name, method, compartment_id=compartment)
                if hasattr(rows, "items") and not isinstance(rows, list):
                    rows = rows.items
                if not isinstance(rows, list):
                    sys.exit("Unexpected provider inventory response shape")
                inventory.setdefault(name, []).extend(oci.util.to_dict(rows))
            buckets = listing(prefix + "-buckets", objects.list_buckets, namespace, compartment)
            inventory.setdefault("buckets", []).extend(oci.util.to_dict(buckets))
            for ad_index, ad in enumerate(ads):
                rows = listing(f"{prefix}-boot-{ad_index}", block.list_boot_volumes,
                               availability_domain=ad.name, compartment_id=compartment)
                inventory.setdefault("boot-volumes", []).extend(oci.util.to_dict(rows))
    save("inventory", inventory)
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    end = now.replace(hour=0, minute=0, second=0, microsecond=0)
    usage = oci.usage_api.UsageapiClient(config, **options)
    usage_rows = {}
    for kind in ("USAGE", "COST"):
        details = oci.usage_api.models.RequestSummarizedUsagesDetails(
            tenant_id=tenancy, time_usage_started=start, time_usage_ended=end,
            granularity="DAILY", query_type=kind,
            group_by=["service", "skuName", "unit", "resourceId"],
        )
        page = None
        seen = set()
        rows = []
        while True:
            response = usage.request_summarized_usages(details, **({"page": page} if page else {}))
            rows.extend(response.data.items)
            next_page = response.headers.get("opc-next-page")
            if not next_page:
                break
            if next_page in seen:
                sys.exit("Usage pagination did not advance")
            seen.add(next_page)
            page = next_page
        usage_rows[kind] = oci.util.to_dict(save("reported-" + kind.lower(), rows))
    active = {name: [item for item in rows if item.get("lifecycle_state") not in
                    ("TERMINATED", "DELETED")] for name, rows in inventory.items()}
    instances = active["instances"]
    if replacement:
        regional = {**config, "region": settings["oci"]["region"]}
        compute = oci.core.ComputeClient(regional, **options)
        clusters = oci.container_engine.ContainerEngineClient(regional, **options)
        pool = oci.util.to_dict(save("replacement-node-pool",
                                     clusters.get_node_pool(foundation["nodePoolId"]).data))
        old = oci.util.to_dict(save("replacement-old-instance",
                                    compute.get_instance(foundation["workerInstanceId"]).data))
        try:
            worker = verify_replacement(foundation, pool, old, instances, active["clusters"])
        except ValueError as error:
            sys.exit(str(error))
        if len(active["volumes"]) != 1 or active["volumes"][0]["id"] != foundation["config"]["id"]:
            sys.exit("Replacement must retain the original config volume")
        if worker["availability_domain"] != settings["oci"]["availabilityDomain"] or \
           active["volumes"][0]["availability_domain"] != worker["availability_domain"]:
            sys.exit("Replacement and retained config volume must remain in the reviewed AD")
    else:
        if len(instances) != 1 or instances[0]["id"] != foundation["workerInstanceId"]:
            sys.exit("Actual compute allocation differs from the reviewed single worker")
        worker = instances[0]
    shape, storage = CONTRACT["worker"], CONTRACT["storage"]
    if worker["shape"] != shape["shape"] or worker["shape_config"]["ocpus"] != shape["maxOcpus"] or \
       worker["shape_config"]["memory_in_gbs"] != shape["maxOcpus"] * shape["memoryPerOcpuGb"]:
        sys.exit("Worker shape allocation differs from the approved envelope")
    if len(active["clusters"]) != 1 or active["clusters"][0]["type"] != CONTRACT["oke"]["type"]:
        sys.exit("Actual cluster allocation is not the single Basic cluster")
    if len(active["nlbs"]) > 1 or any(active[name] for name in ("lbs", "buckets", "volume-backups", "boot-backups")):
        sys.exit("Unexpected load balancer, bucket or backup allocation requires review")
    if len(active["boot-volumes"]) != 1 or len(active["volumes"]) != 1:
        sys.exit("Unexpected boot/config volume allocation")
    boot_gb = settings["oci"].get("workerBootGb", shape["defaultBootGb"])
    if type(boot_gb) is not int or boot_gb not in (shape["defaultBootGb"], shape["largeBootGb"]):
        sys.exit("Unexpected configured worker boot volume size")
    for name, size in (("boot-volumes", boot_gb), ("volumes", storage["configGb"])):
        item = active[name][0]
        if item["size_in_gbs"] != size or item["vpus_per_gb"] != storage["vpusPerGb"]:
            sys.exit("Unexpected volume capacity or performance")
    boot = active["boot-volumes"][0]
    boot_policies = {policy.get("autotune_type") for policy in boot.get("autotune_policies") or []}
    if boot.get("is_auto_tune_enabled") is not True or boot_policies != {"DETACHED_VOLUME"}:
        sys.exit("Unexpected boot-volume auto-tune policy")
    config = active["volumes"][0]
    if config.get("is_auto_tune_enabled") or config.get("autotune_policies"):
        sys.exit("Unexpected config-volume auto-tuning")
    report = {
        "reviewedAt": now.isoformat(), "sources": sources,
        "allSubscribedRegionsAndActiveCompartmentsAndAdsAudited": True,
        "counts": {key: len(value) for key, value in active.items()},
        "instanceCreatedAt": worker["time_created"],
        "workerNetworkBandwidthGbps": worker["shape_config"]["networking_bandwidth_in_gbps"],
        "usageStarted": start.isoformat(), "usageEnded": end.isoformat(),
        "usageRows": len(usage_rows["USAGE"]), "costRows": len(usage_rows["COST"]),
        "currentDayAndReportingLagUncovered": True,
        "productionFloorQualified": False,
        "replacementVerified": replacement,
        "workerInstanceId": worker["id"],
        **({"previousWorkerInstanceId": foundation["workerInstanceId"]} if replacement else {}),
    }
    (private / "production-allocation-review.json").write_text(json.dumps(report, indent=2))
    (private / "production-allocation-review.json").chmod(0o600)
    print(json.dumps({key: report[key] for key in
                     ("counts", "usageRows", "costRows", "currentDayAndReportingLagUncovered")}))
except oci.exceptions.ServiceError as error:
    save("provider-error", {"status": error.status, "code": error.code, "message": error.message})
    sys.exit(f"Read-only provider audit failed: {error.status} {error.code}; diagnostics private")
