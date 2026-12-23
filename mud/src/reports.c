/* *************************************************************************
*   File: reports.c				     Addition to CircleMUD *
*  Usage: Reports for Kaido, the support system: what players file with    *
*         bug, idea and typo, serious errors, and crashes.                 *
*                                                                          *
*  The game never talks to the network for this. It leaves a small file in *
*  REPORT_DIR, and the web server (server/src/utils/kaido) sends it and    *
*  leaves the answer beside it. So a slow or absent Kaido cannot hold up   *
*  the game loop, and there is one place that knows how to send.           *
*                                                                          *
*  A file is some "name: value" lines, an empty line, and the text. It is  *
*  written under another name and renamed, so a reader never sees half.    *
*                                                                          *
*  A crash is found by the next start, never by a signal handler: the game *
*  keeps its last log lines and what it is working on in a mapped file,    *
*  which outlives the process. If that file does not say the last run      *
*  ended properly, it did not.                                             *
*                                                                          *
*  All of it is off, and nothing is written, unless KAIDO_URL and          *
*  KAIDO_API_KEY are both set.                                             *
************************************************************************* */

#include "conf.h"
#include "sysdep.h"

#include <sys/types.h>
#include <sys/stat.h>
#include <sys/mman.h>
#include <sys/file.h>
#include <fcntl.h>
#include <errno.h>
#include <stdarg.h>

#include "structs.h"
#include "utils.h"
#include "comm.h"
#include "db.h"
#include "reports.h"

#ifndef O_CLOEXEC
#define O_CLOEXEC 0
#endif

#define REPORT_DIR	"etc/reports"
#define STATE_FILE	REPORT_DIR "/last-run"

#define PLAYER_WAIT	75	/* seconds until a player is told it failed */
#define MAX_WAITING	32	/* players' reports under way at once       */
#define MAX_KINDS	64	/* different errors told apart              */
#define FLUSH_SECS	60	/* how often repeats are passed on          */

#define STATE_MAGIC	0x504b5231
#define STATE_RUNNING	1
#define STATE_STOPPED	2

#define LOG_LINES	40
#define LOG_LINE_LEN	240

extern struct descriptor_data *descriptor_list;
extern struct room_data *world;
extern const char circlemud_version[];

/* The mapped file. */
struct run_state {
  int magic;
  int size;			/* sizeof, so that a new layout starts anew */
  int state;
  long started;
  long alive;
  char version[96];
  char doing[64];
  int zone, room, mob, obj;
  int next_line;
  char lines[LOG_LINES][LOG_LINE_LEN];
};

struct waiting_report {
  char id[64];			/* empty: free                              */
  char kind[8];
  long idnum;
  time_t deadline;
  int saved;
};

struct error_kind {
  char key[160];		/* empty: free                              */
  char text[LOG_LINE_LEN];
  int count;			/* since it was last passed on              */
  char doing[64];
  int zone, room, mob, obj;
};

static int enabled = 0;
static struct run_state local_state;	/* if the file cannot be mapped     */
static struct run_state *run = &local_state;
static struct waiting_report waiting[MAX_WAITING];
static struct error_kind kinds[MAX_KINDS];
static time_t last_flush = 0;
static volatile int in_signal = 0;


/* ---------------------------------------------------------------- files -- */

static void report_path(char *path, size_t size, const char *id, const char *ext)
{
  snprintf(path, size, "%s/%s%s", REPORT_DIR, id, ext);
}

static int file_exists(const char *path)
{
  struct stat st;
  return stat(path, &st) == 0;
}

/* printf onto the end of a buffer, never past it. */
static void add(char *buf, size_t size, const char *fmt, ...)
{
  size_t used = strlen(buf);
  va_list args;

  if (used + 1 >= size)
    return;
  va_start(args, fmt);
  vsnprintf(buf + used, size - used, fmt, args);
  va_end(args);
}

static int write_report(const char *id, const char *content)
{
  char path[128], tmp[128];
  size_t len = strlen(content);
  ssize_t done;
  int fd;

  report_path(path, sizeof(path), id, ".req");
  report_path(tmp, sizeof(tmp), id, ".tmp");

  if ((fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600)) < 0)
    return 0;
  done = write(fd, content, len);
  if (close(fd) < 0 || done != (ssize_t) len || rename(tmp, path) < 0) {
    unlink(tmp);
    return 0;
  }
  return 1;
}

static void add_run(char *buf, size_t size, struct run_state *r, long now)
{
  add(buf, size, "version: %s\nuptime: %ld\n", r->version,
      now > r->started ? now - r->started : 0L);
}

static void add_place(char *buf, size_t size, const char *doing, int zone,
		      int room, int mob, int obj)
{
  add(buf, size, "doing: %s\n", doing);
  if (zone >= 0)
    add(buf, size, "zone: %d\n", zone);
  if (room >= 0)
    add(buf, size, "room: %d\n", room);
  if (mob >= 0)
    add(buf, size, "mob: %d\n", mob);
  if (obj >= 0)
    add(buf, size, "object: %d\n", obj);
}

static void add_log(char *buf, size_t size, struct run_state *r)
{
  int i;

  add(buf, size, "\n");
  for (i = 0; i < LOG_LINES; i++) {
    char *line = r->lines[(r->next_line + i) % LOG_LINES];
    if (*line)
      add(buf, size, "%.*s\n", LOG_LINE_LEN - 1, line);
  }
}


/* ------------------------------------------------- starting and stopping -- */

static void report_crash(struct run_state *old)
{
  char buf[LOG_LINES * LOG_LINE_LEN + 1024], id[64];

  /* It comes from disk, so do not trust it to be terminated. */
  old->version[sizeof(old->version) - 1] = '\0';
  old->doing[sizeof(old->doing) - 1] = '\0';
  if (old->next_line < 0 || old->next_line >= LOG_LINES)
    old->next_line = 0;

  *buf = '\0';
  add(buf, sizeof(buf), "type: crash\ncount: 1\nstarted: %ld\nlast-active: %ld\n",
      old->started, old->alive);
  add_run(buf, sizeof(buf), old, old->alive);
  add_place(buf, sizeof(buf), old->doing, old->zone, old->room, old->mob, old->obj);
  add_log(buf, sizeof(buf), old);

  sprintf(id, "crash-%ld", old->started);
  write_report(id, buf);
}

/* Called once the game has its port: a second copy started by mistake stops
 * before this, and must not take the running one for a crashed one. */
void report_start(void)
{
  char *url = getenv("KAIDO_URL"), *key = getenv("KAIDO_API_KEY");
  struct run_state *mapped;
  int fd;

  if (!url || !*url || !key || !*key)
    return;

  if (mkdir(REPORT_DIR, 0700) < 0 && errno != EEXIST) {
    perror("Reports are off: " REPORT_DIR);
    return;
  }
  enabled = 1;

  /* Not inherited over a copyover: the new program maps it for itself. The
   * lock keeps two games that share a lib apart; the second does without. */
  fd = open(STATE_FILE, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
  if (fd >= 0) {
    if (flock(fd, LOCK_EX | LOCK_NB) == 0 &&
	ftruncate(fd, sizeof(struct run_state)) == 0) {
      mapped = (struct run_state *) mmap(NULL, sizeof(struct run_state),
			PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
      if (mapped != (struct run_state *) MAP_FAILED)
	run = mapped;	/* fd stays open, for the lock */
    }
    if (run == &local_state)
      close(fd);
  }

  if (run->magic == STATE_MAGIC && run->size == sizeof(struct run_state) &&
      run->state == STATE_RUNNING)
    report_crash(run);

  memset(run, 0, sizeof(struct run_state));
  run->magic = STATE_MAGIC;
  run->size = sizeof(struct run_state);
  run->started = run->alive = time(0);
  snprintf(run->version, sizeof(run->version), "%.*s, built %s",
	   (int) strcspn(circlemud_version, "\r\n"), circlemud_version, __DATE__);
  report_doing("starting up", -1, -1, -1, -1);
  run->state = STATE_RUNNING;
}

void report_stop(void)
{
  report_flush();
  run->state = STATE_STOPPED;
}

void report_stop_from_signal(void)
{
  in_signal = 1;
  run->state = STATE_STOPPED;
}

/* About to abort: keep what is logged for the next start, send nothing. */
void report_abort_from_signal(void)
{
  in_signal = 1;
}


/* --------------------------------------------------------------- errors -- */

void report_doing(const char *what, int zone, int room, int mob, int obj)
{
  if (!enabled)
    return;
  strncpy(run->doing, what, sizeof(run->doing) - 1);
  run->zone = zone;
  run->room = room;
  run->mob = mob;
  run->obj = obj;
}

/* The same error about another number, file or name is the same kind. */
static void make_key(const char *text, char *key, size_t size)
{
  static const char worn[] = "SYSERR: Char is already equipped";
  size_t n = 0;
  int quoted = 0;

  if (!strncmp(text, worn, sizeof(worn) - 1))
    text = worn;		/* ends in two names without quotes */

  for (; *text && n + 1 < size; text++) {
    if (*text == '\'') {
      quoted = !quoted;
      key[n++] = *text;
    } else if (quoted)
      continue;
    else if (isdigit((unsigned char) *text)) {
      if (!n || key[n - 1] != '#')
	key[n++] = '#';
    } else if (*text == '/') {
      key[n++] = *text;
      while (text[1] && text[1] != ' ' && text[1] != ':')
	text++;
    } else
      key[n++] = *text;
  }
  key[n] = '\0';
}

static void flush_kind(int nr)
{
  struct error_kind *e = kinds + nr;
  char buf[LOG_LINES * LOG_LINE_LEN + 1024], id[64], path[128];

  /* One file for each kind: while nobody collects them (the web server is
   * down) the count goes on here and the disk does not fill up. */
  sprintf(id, "error-%d", nr);
  report_path(path, sizeof(path), id, ".req");
  if (file_exists(path))
    return;

  *buf = '\0';
  add(buf, sizeof(buf), "type: error\ncount: %d\nkey: %s\nerror: %s\n",
      e->count, e->key, e->text);
  add_run(buf, sizeof(buf), run, time(0));
  add_place(buf, sizeof(buf), e->doing, e->zone, e->room, e->mob, e->obj);
  add_log(buf, sizeof(buf), run);

  if (write_report(id, buf))
    e->count = 0;
}

static void note_error(const char *text)
{
  char key[sizeof(kinds[0].key)];
  struct error_kind *e;
  int nr;

  make_key(text, key, sizeof(key));
  for (nr = 0; nr < MAX_KINDS && *kinds[nr].key; nr++)
    if (!strcmp(kinds[nr].key, key))
      break;
  if (nr == MAX_KINDS)
    return;			/* far past what a day's reports can hold */

  e = kinds + nr;
  if (!e->count++) {
    snprintf(e->text, sizeof(e->text), "%s", text);
    strcpy(e->doing, run->doing);
    e->zone = run->zone;
    e->room = run->room;
    e->mob = run->mob;
    e->obj = run->obj;
  }
  /* The first one at once, since the game may be about to exit over it. */
  if (!*e->key) {
    strcpy(e->key, key);
    flush_kind(nr);
  }
}

void report_flush(void)
{
  int nr;

  if (!enabled)
    return;
  last_flush = time(0);
  for (nr = 0; nr < MAX_KINDS && *kinds[nr].key; nr++)
    if (kinds[nr].count)
      flush_kind(nr);
}

void report_log_line(const char *line)
{
  char clean[LOG_LINE_LEN];
  int i;

  if (!enabled)
    return;

  for (i = 0; line[i] && i < LOG_LINE_LEN - 1; i++)
    clean[i] = isprint((unsigned char) line[i]) ? line[i] : ' ';
  while (i > 0 && clean[i - 1] == ' ')
    i--;
  clean[i] = '\0';
  if (!*clean)
    return;

  /* Passed on before it joins the log lines, which are those before it.
   * With dots it goes on about the line above (see log_zone_error). */
  if (!in_signal && !strncmp(clean, "SYSERR", 6) && strncmp(clean, "SYSERR: ...", 11))
    note_error(clean);

  strcpy(run->lines[run->next_line], clean);
  run->alive = time(0);
  run->next_line = (run->next_line + 1) % LOG_LINES;
}


/* ------------------------------------------------------ players' reports -- */

int report_player(struct char_data *ch, const char *kind, const char *text, int saved)
{
  static int counter = 0;
  struct waiting_report *w;
  char buf[MAX_STRING_LENGTH];
  int i;

  if (!enabled)
    return REPORT_OFF;

  for (i = 0; i < MAX_WAITING && *waiting[i].id; i++);
  if (i == MAX_WAITING)
    return REPORT_FAILED;
  w = waiting + i;

  *buf = '\0';
  add(buf, sizeof(buf), "type: %s\nplayer: %ld\nname: %s\nlevel: %d\nroom: %d\n",
      kind, GET_IDNUM(ch), GET_NAME(ch), GET_LEVEL(ch),
      ch->in_room == NOWHERE ? -1 : world[ch->in_room].number);
  add_run(buf, sizeof(buf), run, time(0));
  add(buf, sizeof(buf), "\n%s\n", text);

  snprintf(w->id, sizeof(w->id), "player-%ld-%d-%d", (long) time(0),
	   (int) getpid(), ++counter);
  if (!write_report(w->id, buf)) {
    *w->id = '\0';
    return REPORT_FAILED;
  }
  snprintf(w->kind, sizeof(w->kind), "%s", kind);
  w->idnum = GET_IDNUM(ch);
  w->deadline = time(0) + PLAYER_WAIT;
  w->saved = saved;
  return REPORT_QUEUED;
}

static struct descriptor_data *find_player(long idnum)
{
  struct descriptor_data *d;
  struct char_data *ch;

  for (d = descriptor_list; d; d = d->next) {
    ch = d->original ? d->original : d->character;
    if (!d->connected && ch && GET_IDNUM(ch) == idnum)
      return d;
  }
  return NULL;
}

static void check_waiting(struct waiting_report *w)
{
  char path[128], answer[64] = "", msg[256];
  struct descriptor_data *d;
  int fd, len;

  report_path(path, sizeof(path), w->id, ".res");
  if (!file_exists(path) && time(0) < w->deadline)
    return;

  /* Do not write into the middle of somebody's letter or a page of help. */
  d = find_player(w->idnum);
  if (d && (d->str || d->showstr_count))
    return;

  if ((fd = open(path, O_RDONLY | O_CLOEXEC)) >= 0) {
    if ((len = read(fd, answer, sizeof(answer) - 1)) > 0)
      answer[len] = '\0';
    close(fd);
    unlink(path);
  } else {
    /* Take it back, so that what the player hears now stays true. */
    report_path(path, sizeof(path), w->id, ".req");
    unlink(path);
  }
  answer[strcspn(answer, "\r\n")] = '\0';

  if (!strncmp(answer, "ok ", 3) && isdigit((unsigned char) answer[3]))
    snprintf(msg, sizeof(msg), "\r\nYour %s report has arrived. Its number is %.12s. Thank you!\r\n",
	     w->kind, answer + 3);
  else if (!strncmp(answer, "ok", 2))
    snprintf(msg, sizeof(msg), "\r\nYour %s report has arrived. Thank you!\r\n", w->kind);
  else
    snprintf(msg, sizeof(msg), "\r\n%s %s\r\n",
	     !strcmp(answer, "limited") ?
	     "You have sent a lot of reports this hour, so this one was not sent." :
	     "Sorry, your report could not be sent.",
	     w->saved ? "It is written down here for the gods to read." :
	     "Please try again later.");

  *w->id = '\0';
  if (d)
    SEND_TO_Q(msg, d);
}

/* Once a second, from heartbeat(). */
void report_pulse(void)
{
  int i;

  if (!enabled)
    return;

  run->alive = time(0);
  for (i = 0; i < MAX_WAITING; i++)
    if (*waiting[i].id)
      check_waiting(waiting + i);
  if (run->alive - last_flush >= FLUSH_SECS)
    report_flush();
}
