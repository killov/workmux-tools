"""Render device choice of blendercraft, kept apart from driver.py so it is tested without bpy."""

# NVIDIA only: WorkMux hands the container an NVIDIA GPU; OptiX is faster than CUDA on the cards that have it.
GPU_TYPES = ("OPTIX", "CUDA")

NO_GPU_NOTE = "GPU requested (WORKMUX_GPU=1) but Cycles found no CUDA/OptiX device; rendering on CPU"


def wants_gpu(env):
    return env.get("WORKMUX_GPU", "0").strip() == "1"


def choose(want_gpu, available, skip=()):
    """Pick the Cycles device.

    available maps a compute type ("OPTIX", "CUDA") to the names of its GPU devices; skip lists the compute types
    that already failed to render, so the next one is tried.
    """
    cpu = {"device": "CPU", "compute_type": "NONE", "devices": []}
    if not want_gpu:
        return {**cpu, "note": None}
    failed = f"Cycles failed to render on {'/'.join(skip)}" if skip else None
    for compute_type in GPU_TYPES:
        if compute_type not in skip and available.get(compute_type):
            return {"device": "GPU", "compute_type": compute_type, "devices": list(available[compute_type]), "note": failed}
    return {**cpu, "note": f"{failed}; rendering on CPU" if failed else NO_GPU_NOTE}
