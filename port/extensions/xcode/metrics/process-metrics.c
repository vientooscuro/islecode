// One already launched simulator process. No task port or debugger stop is needed to read these counters.
#define _DARWIN_C_SOURCE 1
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <sys/wait.h>
#include <unistd.h>

#ifdef RUSAGE_INFO_V6
typedef struct rusage_info_v6 Usage;
#else
typedef struct rusage_info_v4 Usage;
#endif

static int read_usage(pid_t pid, Usage *usage) {
#ifdef RUSAGE_INFO_V6
	static int flavor = RUSAGE_INFO_V6;
	if (flavor == RUSAGE_INFO_V6) {
		if (proc_pid_rusage(pid, flavor, (rusage_info_t *)usage) == 0) return 0;
		if (errno != EINVAL) return -1;
		flavor = RUSAGE_INFO_V4;
	}
#endif
	return proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)usage);
}

static volatile sig_atomic_t stopping;

static void stop(int signum) {
	(void)signum;
	stopping = 1;
}

// Use stderr as a separate, optional CSV channel. Own the child here so an extension host crash stops it too.
static pid_t start_network(char *pid) {
	char *args[] = {"nettop", "-P", "-n", "-x", "-p", pid, "-J", "bytes_in,bytes_out", "-L", "0", "-s", "1", NULL};
	// nettop otherwise block-buffers CSV on a pipe for minutes.
	char *env[] = {"PATH=/usr/bin:/bin", "LC_ALL=C", "STDBUF1=L", NULL};
	posix_spawn_file_actions_t actions;
	if (posix_spawn_file_actions_init(&actions) != 0) return 0;
	pid_t child = 0;
	if (posix_spawn_file_actions_adddup2(&actions, STDERR_FILENO, STDOUT_FILENO) == 0 &&
		posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0) == 0 &&
		posix_spawn(&child, "/usr/bin/nettop", &actions, NULL, args, env) != 0) {
		child = 0;
	}
	posix_spawn_file_actions_destroy(&actions);
	return child;
}

static int monitor(pid_t pid, mach_port_t host, pid_t parent, char *network_pid, pid_t *nettop) {
	mach_timebase_info_data_t timebase;
	if (mach_timebase_info(&timebase) != KERN_SUCCESS || !timebase.denom) return 3;
	const double micros = (double)timebase.numer / timebase.denom / 1000;
	long cores = sysconf(_SC_NPROCESSORS_ONLN);
	int64_t memory;
	size_t size = sizeof(memory);
	if (sysctlbyname("hw.memsize", &memory, &size, NULL, 0) != 0) memory = -1;

	uint64_t started = 0;
	while (!stopping && parent > 1 && getppid() == parent) {
		struct proc_bsdshortinfo owner;
		if (proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &owner, sizeof(owner)) != sizeof(owner)) {
			return errno == ESRCH ? 0 : 2;
		}
		if (owner.pbsi_uid != geteuid() || owner.pbsi_ruid != getuid()) return 2;
		Usage usage = {0};
		if (read_usage(pid, &usage) != 0) return errno == ESRCH ? 0 : 3;
		// A PID can outlive its original process. Never emit a sample from its replacement.
		if (usage.ri_proc_exit_abstime || (started && started != usage.ri_proc_start_abstime)) return 0;
		if (!usage.ri_proc_start_abstime) return 3;
		if (!started && network_pid) *nettop = start_network(network_pid);
		if (*nettop > 0 && waitpid(*nettop, NULL, WNOHANG) == *nettop) *nettop = 0;
		started = usage.ri_proc_start_abstime;
		const uint64_t now = mach_absolute_time();
		int64_t energy = -1;
#ifdef RUSAGE_INFO_V6
		if (usage.ri_energy_nj) energy = (int64_t)usage.ri_energy_nj;
#endif
		vm_statistics64_data_t vm;
		mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
		int64_t free_bytes = -1;
		if (host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &count) == KERN_SUCCESS) {
			free_bytes = (int64_t)vm.free_count * vm_kernel_page_size;
		}
		host_cpu_load_info_data_t cpu;
		count = HOST_CPU_LOAD_INFO_COUNT;
		const int have_cpu = host_statistics(host, HOST_CPU_LOAD_INFO, (host_info_t)&cpu, &count) == KERN_SUCCESS;
		// Record order is shared with lib/process-metrics.js. -1 denotes missing values.
		printf("%.0f %.0f %" PRIu64 " %" PRId64 " %" PRId64 " %ld %" PRIu64 " %" PRIu64 " %" PRIu64 " %" PRId64,
			now * micros, (usage.ri_user_time + usage.ri_system_time) * micros,
			usage.ri_phys_footprint, memory, free_bytes, cores,
			usage.ri_diskio_bytesread, usage.ri_diskio_byteswritten, usage.ri_interrupt_wkups, energy);
		if (have_cpu) {
			printf(" %u %u %u %u\n", cpu.cpu_ticks[CPU_STATE_USER], cpu.cpu_ticks[CPU_STATE_SYSTEM],
				cpu.cpu_ticks[CPU_STATE_NICE], cpu.cpu_ticks[CPU_STATE_IDLE]);
		} else {
			printf(" -1 -1 -1 -1\n");
		}
		if (fflush(stdout) != 0 || stopping) return 0;
		sleep(1);
	}
	return 0;
}

int main(int argc, char **argv) {
	if ((argc != 2 && !(argc == 3 && strcmp(argv[2], "--network") == 0)) || argv[1][0] < '1' || argv[1][0] > '9') return 1;
	char *end;
	long pid = strtol(argv[1], &end, 10);
	if (*end || pid <= 1 || pid > INT_MAX) return 1;
	signal(SIGTERM, stop);
	signal(SIGPIPE, stop);
	signal(SIGCHLD, SIG_DFL);
	pid_t nettop = 0;
	mach_port_t host = mach_host_self();
	int status = monitor((pid_t)pid, host, getppid(), argc == 3 ? argv[1] : NULL, &nettop);
	mach_port_deallocate(mach_task_self(), host);
	if (nettop > 0 && waitpid(nettop, NULL, WNOHANG) == 0) {
		kill(nettop, SIGTERM);
		waitpid(nettop, NULL, 0);
	}
	return status;
}
