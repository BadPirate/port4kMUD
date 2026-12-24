/* *************************************************************************
*   File: suggest.c				     Addition to CircleMUD *
*  Usage: "Did you mean ...?" for a command the game does not have. Finds  *
*         commands that mean about the same (suggest_words.h, made ahead   *
*         of time from word embeddings by util/suggest_words.js) and       *
*         commands that are spelled about the same, and runs one when the  *
*         player's next line says yes.                                     *
*                                                                          *
*  Everything is looked up in memory: the game loop is a single thread, so *
*  asking another service here would hold up every player.                 *
************************************************************************* */

#include "conf.h"
#include "sysdep.h"

#include "structs.h"
#include "utils.h"
#include "comm.h"
#include "interpreter.h"
#include "suggest.h"
#include "suggest_words.h"

ACMD(do_action);
ACMD(do_discord);
ACMD(do_move);
ACMD(do_quit);
ACMD(do_too_short);
struct alias *find_alias(struct alias *alias_list, char *str);

#define NUM_SUGGEST_WORDS \
  ((int) (sizeof(suggest_words) / sizeof(suggest_words[0])))

/* Longer words than this are not a slip in a command. */
#define MAX_WORD 20
/* What spelling_distance gives for words that are not alike. */
#define FAR_OFF 99

static struct descriptor_data *typed_by = NULL;

void suggest_set_typed(struct descriptor_data *d)
{
  typed_by = d;
}

struct descriptor_data *suggest_take_typed(void)
{
  struct descriptor_data *d = typed_by;

  typed_by = NULL;
  return d;
}

/* Whether ch may be told about a command, and typing its name runs it. */
static int can_offer(struct char_data *ch, int cmd)
{
  const struct command_info *info = &cmd_info[cmd];

  if (cmd <= 0 || !isalpha(*info->command) || info->command_pointer == NULL)
    return 0;
  if (info->command_pointer == do_too_short || info->command_pointer == do_discord)
    return 0;
  if (info->command_pointer == do_quit && strcmp(info->command, "quit"))
    return 0;
  if (IS_NPC(ch) && info->minimum_level >= LVL_IMMORT)
    return 0;
  return lookup_command(ch, info->command) == cmd;
}

static void offer(struct descriptor_data *d, int cmd)
{
  int i;

  if (d->num_suggested >= MAX_SUGGESTIONS || !can_offer(d->character, cmd))
    return;
  for (i = 0; i < d->num_suggested; i++)
    if (d->suggested[i] == cmd)
      return;
  d->suggested[d->num_suggested++] = cmd;
}

/*
 * How many letters are wrong, missing, extra or swapped with the next one.
 * Words of up to four letters may have one such slip, longer ones two.
 */
static int spelling_distance(const char *typed, const char *command)
{
  int cost[MAX_WORD + 1][MAX_WORD + 1];
  int tlen = strlen(typed), clen = strlen(command), i, j, best;

  if (tlen < 3 || clen < 3 || tlen > MAX_WORD || clen > MAX_WORD)
    return FAR_OFF;

  for (i = 0; i <= tlen; i++)
    cost[i][0] = i;
  for (j = 0; j <= clen; j++)
    cost[0][j] = j;
  for (i = 1; i <= tlen; i++)
    for (j = 1; j <= clen; j++) {
      best = cost[i - 1][j - 1] + (typed[i - 1] != command[j - 1]);
      best = MIN(best, cost[i - 1][j] + 1);
      best = MIN(best, cost[i][j - 1] + 1);
      if (i > 1 && j > 1 && typed[i - 1] == command[j - 2] &&
	  typed[i - 2] == command[j - 1])
	best = MIN(best, cost[i - 2][j - 2] + 1);
      cost[i][j] = best;
    }

  best = cost[tlen][clen];
  return best <= (tlen <= 4 ? 1 : 2) ? best : FAR_OFF;
}

/* The commands that suggest_words.h has for a word. */
static void offer_by_meaning(struct descriptor_data *d, const char *word)
{
  int low = 0, high = NUM_SUGGEST_WORDS - 1, middle, order;
  char names[MAX_INPUT_LENGTH], *name;

  while (low <= high) {
    middle = (low + high) / 2;
    if ((order = strcmp(word, suggest_words[middle].word)) == 0) {
      strcpy(names, suggest_words[middle].commands);
      for (name = strtok(names, " "); name; name = strtok(NULL, " "))
	offer(d, find_command(name));
      return;
    }
    if (order < 0)
      high = middle - 1;
    else
      low = middle + 1;
  }
}

/*
 * The commands spelled most like a word, and only those: with one slip away
 * found, two away is noise. Most slips leave the first letter right, and
 * things to do matter more than socials.
 */
static void offer_by_spelling(struct descriptor_data *d, const char *word)
{
  int cmd, pass, closest = FAR_OFF, group;

  for (cmd = 1; *cmd_info[cmd].command != '\n'; cmd++)
    if (can_offer(d->character, cmd))
      closest = MIN(closest, spelling_distance(word, cmd_info[cmd].command));
  if (closest == FAR_OFF)
    return;

  for (pass = 0; pass < 4; pass++)
    for (cmd = 1; *cmd_info[cmd].command != '\n'; cmd++) {
      group = (*cmd_info[cmd].command != *word) * 2 +
	(cmd_info[cmd].command_pointer == do_action);
      if (group == pass &&
	  spelling_distance(word, cmd_info[cmd].command) == closest)
	offer(d, cmd);
    }
}

/* "walk north": here a direction is a command, so that is all it takes. */
static int offer_direction(struct descriptor_data *d, const char *word, const char *args)
{
  static const char *going[] = { "walk", "run", "move", "travel", "head", NULL };
  char direction[MAX_INPUT_LENGTH];
  int i, cmd;

  for (i = 0; going[i] && strcmp(word, going[i]); i++);
  if (!going[i])
    return 0;
  any_one_arg((char *) args, direction);
  if (!*direction || (cmd = lookup_command(d->character, direction)) < 0 ||
      cmd_info[cmd].command_pointer != do_move)
    return 0;
  offer(d, cmd);
  return d->num_suggested;
}

void suggest_commands(struct descriptor_data *d, const char *word, const char *args)
{
  char out[MAX_STRING_LENGTH], shown[MAX_INPUT_LENGTH];
  int i, len;

  d->num_suggested = 0;
  *d->suggest_args = '\0';
  if (!offer_direction(d, word, args)) {
    /* any_one_arg left the space before the arguments, if there are any */
    snprintf(d->suggest_args, sizeof(d->suggest_args), "%s", args);
    offer_by_meaning(d, word);
    if (!d->num_suggested)
      offer_by_spelling(d, word);
  }
  /* A longer name must not push the end off the line. */
  for (i = 0; i < d->num_suggested; i++)
    if (strlen(cmd_info[d->suggested[i]].command) + strlen(d->suggest_args) >=
	MAX_INPUT_LENGTH)
      d->num_suggested = 0;
  if (!d->num_suggested)
    return;

  strcpy(shown, d->suggest_args);
  delete_doubledollar(shown);

  if (d->num_suggested == 1)
    snprintf(out, sizeof(out), "Did you mean '%s%s'? Type yes to do that.\r\n",
	     cmd_info[d->suggested[0]].command, shown);
  else {
    len = snprintf(out, sizeof(out), "Did you mean one of these? Type its number.\r\n");
    for (i = 0; i < d->num_suggested; i++)
      len += snprintf(out + len, sizeof(out) - len, "  %d) %s%s\r\n", i + 1,
		      cmd_info[d->suggested[i]].command, shown);
  }
  send_to_char(out, d->character);
}

int suggest_confirm(struct descriptor_data *d, char *input, int aliased)
{
  char word[MAX_INPUT_LENGTH], *rest;
  int offered = d->num_suggested, choice;

  d->num_suggested = 0;
  if (!offered || aliased)
    return 0;

  rest = any_one_arg(input, word);
  skip_spaces(&rest);
  if (*rest)
    return 0;

  if (!strcmp(word, "yes") || !strcmp(word, "y"))
    choice = 0;			/* the best one comes first */
  else if (isdigit(*word) && !word[1])
    choice = *word - '1';
  else
    return 0;
  if (choice < 0 || choice >= offered)
    return 0;

  /* Their own alias for this wins, as it does for every other command. */
  if (!IS_NPC(d->character) && find_alias(GET_ALIASES(d->character), word))
    return 0;

  snprintf(input, MAX_INPUT_LENGTH, "%s%s",
	   cmd_info[d->suggested[choice]].command, d->suggest_args);
  return 1;
}
