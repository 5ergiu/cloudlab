import unittest

from scripts.worker_replacement import verify_replacement


class WorkerReplacementTest(unittest.TestCase):
    def setUp(self):
        self.foundation = {"workerInstanceId": "old", "nodePoolId": "pool", "clusterId": "cluster"}
        self.old = {"id": "old", "lifecycle_state": "TERMINATED"}
        self.worker = {"id": "new", "lifecycle_state": "RUNNING", "compartment_id": "compartment",
                       "availability_domain": "ad"}
        self.cluster = {"id": "cluster", "type": "BASIC_CLUSTER", "lifecycle_state": "ACTIVE",
                        "kubernetes_version": "v1.37.1", "compartment_id": "compartment"}
        self.pool = {"id": "pool", "cluster_id": "cluster", "compartment_id": "compartment",
                     "lifecycle_state": "ACTIVE",
                     "kubernetes_version": "v1.37.1",
                     "nodes": [{"id": "new", "node_pool_id": "pool", "lifecycle_state": "ACTIVE",
                                "kubernetes_version": "v1.37.1", "availability_domain": "ad"}]}

    def verify(self):
        return verify_replacement(self.foundation, self.pool, self.old, [self.worker], [self.cluster])

    def test_accepts_the_provider_verified_replacement(self):
        self.assertEqual(self.verify(), self.worker)

    def test_ignores_only_the_original_node_listed_as_deleted(self):
        self.pool["nodes"].insert(0, {"id": "old", "lifecycle_state": "DELETED"})
        self.assertEqual(self.verify(), self.worker)
        self.pool["nodes"][0] = {"id": "other", "lifecycle_state": "DELETED"}
        with self.assertRaises(ValueError):
            self.verify()

    def test_rejects_old_worker_not_terminated_or_an_unrelated_instance(self):
        self.old["lifecycle_state"] = "STOPPING"
        with self.assertRaises(ValueError):
            self.verify()
        self.old["lifecycle_state"] = "TERMINATED"
        self.worker["id"] = "unrelated"
        with self.assertRaises(ValueError):
            self.verify()

    def test_rejects_multiple_workers_and_inconsistent_pool_or_versions(self):
        with self.assertRaises(ValueError):
            verify_replacement(self.foundation, self.pool, self.old,
                               [self.worker, self.worker], [self.cluster])
        self.pool["nodes"][0]["kubernetes_version"] = "v1.36.4"
        with self.assertRaises(ValueError):
            self.verify()
        self.pool["nodes"][0]["kubernetes_version"] = "v1.37.1"
        self.pool["cluster_id"] = "other"
        with self.assertRaises(ValueError):
            self.verify()
        self.pool["cluster_id"] = "cluster"
        self.worker["availability_domain"] = "other"
        with self.assertRaises(ValueError):
            self.verify()
        self.worker["availability_domain"] = "ad"
        self.pool["kubernetes_version"] = None
        self.cluster["kubernetes_version"] = None
        self.pool["nodes"][0]["kubernetes_version"] = None
        with self.assertRaises(ValueError):
            self.verify()
