"""Stop a subprocess and its children when a run or dependency install is cancelled."""

import os
import signal
from contextlib import contextmanager


def _windows_job(proc):
    """Attach before sending any code to the blocked worker's stdin.

    Descendant enumeration after a cooperative worker exits is too late on
    Windows. Keep the whole job addressable even after the leader has gone.
    """
    import ctypes
    from ctypes.wintypes import BOOL, HANDLE, LPCWSTR, LPVOID, UINT

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = (LPVOID, LPCWSTR)
    kernel.CreateJobObjectW.restype = HANDLE
    kernel.AssignProcessToJobObject.argtypes = (HANDLE, HANDLE)
    kernel.AssignProcessToJobObject.restype = BOOL
    kernel.TerminateJobObject.argtypes = (HANDLE, UINT)
    kernel.TerminateJobObject.restype = BOOL
    kernel.CloseHandle.argtypes = (HANDLE,)
    kernel.CloseHandle.restype = BOOL
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    if not kernel.AssignProcessToJobObject(job, int(proc._handle)):
        error = ctypes.get_last_error()
        kernel.CloseHandle(job)
        raise ctypes.WinError(error)
    return kernel, job


@contextmanager
def resident_tree(proc):
    """Reap all resident descendants, including after a cooperative stop."""
    if os.name == "posix":
        try:
            yield
        finally:
            terminate(proc)
        return
    try:
        kernel, job = _windows_job(proc)
    except BaseException:
        terminate(proc)
        raise
    try:
        yield
    finally:
        try:
            if not kernel.TerminateJobObject(job, 1):
                terminate(proc)
        finally:
            kernel.CloseHandle(job)
        proc.wait()


def terminate(proc):
    if os.name == "posix":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    else:
        import psutil

        try:
            for child in psutil.Process(proc.pid).children(recursive=True):
                try:
                    child.kill()
                except psutil.NoSuchProcess:
                    pass
        except psutil.NoSuchProcess:
            pass
        proc.kill()
    proc.wait()
