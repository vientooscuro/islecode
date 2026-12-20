// Swift Build's per-command SWBBUILDSERVICE_PATH override. Keep Apple's service
// as xcodebuild's direct child (including its stdin, PID, exit status and signals).
// The reader forwards stdout unchanged and sends only numbers to a private socket.
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// SWBProtocol.BuildOperationProgressUpdated uses MessagePack strings.
static const uint8_t *string_end(const uint8_t **cursor, const uint8_t *end) {
    const uint8_t *p = *cursor;
    if (p == end) return NULL;
    unsigned tag = *p++, size;
    if ((tag & 0xe0) == 0xa0) size = tag & 31;
    else if (tag == 0xd9 && p < end) size = *p++;
    else if (tag == 0xda && end - p >= 2) {
        size = p[0] * 256 + p[1];
        p += 2;
    } else return NULL;
    if ((size_t)(end - p) < size) return NULL;
    *cursor = p;
    return p + size;
}

static void progress(int output, const uint8_t *data, size_t length) {
    static const char prefix[] = "\xb6" "BUILD_PROGRESS_UPDATED\x94";
    if (length < sizeof(prefix) + 11 || memcmp(data, prefix, sizeof(prefix) - 1)) return;
    const uint8_t *p = data + sizeof(prefix) - 1;
    const uint8_t *number = data + length - 10;
    if (*number != 0xcb || (number[9] != 0xc2 && number[9] != 0xc3)) return;
    if (*p == 0xc0) p++;
    else if (!(p = string_end(&p, number))) return;
    if (string_end(&p, number) != number) return;

    uint64_t bits = 0;
    for (unsigned i = 1; i <= 8; ++i) bits = (bits << 8) | number[i];
    double percent;
    memcpy(&percent, &bits, sizeof(percent));
    if (!(percent >= 0 && percent <= 100)) percent = -1;

    // Swift Build's activityMessageFractionString uses U+2009 around '/'.
    unsigned current = 0, total = 0;
    char status[80];
    size_t size = number - p;
    if (size < sizeof(status)) {
        memcpy(status, p, size);
        status[size] = 0;
        int end = 0;
        if (sscanf(status, "%9u\u2009/\u2009%9u%n", &current, &total, &end) != 2)
            if (sscanf(status, "%9u / %9u%n", &current, &total, &end) != 2)
                sscanf(status, "Building %9u of %9u tasks%n", &current, &total, &end);
        if ((size_t)end != size || current > total || total > 999999999) current = total = 0;
    }
    if (!total && percent < 0) return;
    char record[80];
    int n = snprintf(record, sizeof(record), "%u %u %.4f\n", current, total, percent);
    if (n > 0 && (size_t)n < sizeof(record)) (void)write(output, record, (size_t)n);
}

// SWBBuildServiceConnection.HeaderFrame: UInt64 channel, UInt32 little-endian
// size. Never allocate from a frame length or wait for a frame before forwarding.
static void observe(int output, const uint8_t *bytes, size_t count) {
    static uint8_t header[12], body[1024];
    static size_t filled, used;
    while (count) {
        while (filled < sizeof(header) && count) {
            header[filled++] = *bytes++;
            count--;
        }
        if (filled < sizeof(header)) return;
        uint32_t length;
        memcpy(&length, header + 8, sizeof(length));
        size_t part = length - used;
        if (part > count) part = count;
        if (length <= sizeof(body)) memcpy(body + used, bytes, part);
        used += part;
        bytes += part;
        count -= part;
        if (used == length) {
            if (length <= sizeof(body)) progress(output, body, length);
            filled = used = 0;
        }
    }
}

static void forward(int input, int output) {
    uint8_t buffer[65536];
    for (;;) {
        ssize_t length = read(input, buffer, sizeof(buffer));
        if (length < 0 && errno == EINTR) continue;
        if (length <= 0) _exit(length < 0);
        for (ssize_t i = 0; i < length;) {
            ssize_t n = write(STDOUT_FILENO, buffer + i, (size_t)(length - i));
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) _exit(1);
            i += n;
        }
        observe(output, buffer, (size_t)length);
    }
}

// A missing listener leaves the service running directly. A slow listener
// must never block the service's replies to xcodebuild.
static int connect_progress(void) {
    struct sockaddr_un address = { .sun_family = AF_UNIX };
    const char *path = getenv("ISLECODE_SWB_PROGRESS");
    if (!path || path[0] != '/' || strlen(path) >= sizeof(address.sun_path)) return -1;
    memcpy(address.sun_path, path, strlen(path) + 1);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFL, O_NONBLOCK) < 0 || connect(fd, (struct sockaddr *)&address, sizeof(address)) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

int main(void) {
    const char *path = getenv("ISLECODE_SWB_SERVICE");
    if (!path || path[0] != '/' || strcmp(strrchr(path, '/'), "/SWBBuildService")) return 1;
    char *service = strdup(path);
    if (!service) return 1;
    int output = connect_progress();
    unsetenv("ISLECODE_SWB_PROGRESS");
    unsetenv("ISLECODE_SWB_SERVICE");
    unsetenv("SWBBUILDSERVICE_PATH");
    char *leaf = strrchr(service, '/');
    *leaf = 0;
    if (chdir(service)) return 1;
    *leaf = '/';

    // If the optional relay cannot start, run the service directly.
    int fds[2];
    if (output >= 0 && pipe(fds) == 0) {
        pid_t pid = fork();
        if (pid == 0) {
            signal(SIGPIPE, SIG_IGN);
            close(STDIN_FILENO);
            close(STDERR_FILENO);
            close(fds[1]);
            forward(fds[0], output);
        }
        close(fds[0]);
        if (pid > 0) dup2(fds[1], STDOUT_FILENO);
        close(fds[1]);
    }
    if (output >= 0) close(output);
    execl(service, service, NULL);
    return 1;
}
