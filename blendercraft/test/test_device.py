"""Render device choice without a GPU machine: python3 -m unittest discover -s test (from blendercraft/)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from device import NO_GPU_NOTE, choose, wants_gpu  # noqa: E402

RTX = ["NVIDIA GeForce RTX 4090"]


class WantsGpu(unittest.TestCase):
    def test_only_one_means_gpu(self):
        self.assertTrue(wants_gpu({"WORKMUX_GPU": "1"}))
        for value in ("0", "", "true", "2"):
            self.assertFalse(wants_gpu({"WORKMUX_GPU": value}), value)
        self.assertFalse(wants_gpu({}))


class Choose(unittest.TestCase):
    def test_workmux_gpu_0_renders_on_cpu_without_note(self):
        choice = choose(False, {"OPTIX": RTX, "CUDA": RTX})
        self.assertEqual(choice, {"device": "CPU", "compute_type": "NONE", "devices": [], "note": None})

    def test_workmux_gpu_1_without_devices_falls_back_to_cpu_with_note(self):
        for available in ({}, {"OPTIX": [], "CUDA": []}):
            choice = choose(True, available)
            self.assertEqual(choice["device"], "CPU")
            self.assertEqual(choice["note"], NO_GPU_NOTE)

    def test_cuda_only(self):
        choice = choose(True, {"OPTIX": [], "CUDA": RTX})
        self.assertEqual(choice, {"device": "GPU", "compute_type": "CUDA", "devices": RTX, "note": None})

    def test_optix_wins_over_cuda(self):
        choice = choose(True, {"OPTIX": RTX, "CUDA": RTX})
        self.assertEqual((choice["device"], choice["compute_type"]), ("GPU", "OPTIX"))

    def test_failed_optix_falls_back_to_cuda_then_cpu(self):
        cuda = choose(True, {"OPTIX": RTX, "CUDA": RTX}, skip=("OPTIX",))
        self.assertEqual((cuda["device"], cuda["compute_type"]), ("GPU", "CUDA"))
        self.assertIn("OPTIX", cuda["note"])
        cpu = choose(True, {"OPTIX": RTX, "CUDA": RTX}, skip=("OPTIX", "CUDA"))
        self.assertEqual(cpu["device"], "CPU")
        self.assertEqual(cpu["note"], "Cycles failed to render on OPTIX/CUDA; rendering on CPU")


if __name__ == "__main__":
    unittest.main()
