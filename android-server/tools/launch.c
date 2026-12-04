#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    pid_t child = fork();
    if (child < 0) {
        perror("fork");
        return 1;
    }
    if (child == 0) {
        if (setpgid(0, 0) < 0) _exit(1);
        int input = open("/dev/null", O_RDONLY);
        if (input < 0 || dup2(input, STDIN_FILENO) < 0) _exit(1);
        if (input != STDIN_FILENO) close(input);
        execv(argv[1], argv + 1);
        perror("exec");
        _exit(1);
    }
    setpgid(child, child);
    struct pollfd input = {.fd = STDIN_FILENO, .events = POLLIN};
    int status;
    // The Android process owns the pipe. Closing it also stops video jobs in the group.
    for (;;) {
        pid_t finished = waitpid(child, &status, WNOHANG);
        if (finished == child) {
            kill(-child, SIGTERM);
            return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
        }
        if (finished < 0 && errno != EINTR) return 1;
        if (poll(&input, 1, 150) > 0) break;
    }
    kill(-child, SIGTERM);
    for (int attempt = 0; attempt < 10; attempt++) {
        if (waitpid(child, &status, WNOHANG) == child) break;
        usleep(100000);
    }
    kill(-child, SIGKILL);
    return 0;
}
