/* *************************************************************************
*   File: suggest.h				     Addition to CircleMUD *
*  Usage: See suggest.c.                                                   *
************************************************************************* */

/* The next line command_interpreter gets was typed by this player. */
void suggest_set_typed(struct descriptor_data *d);
/* Who typed the line, or NULL for a line from force, order or at. */
struct descriptor_data *suggest_take_typed(void);

/* Offers commands close to word, which is not one. args is what follows it. */
void suggest_commands(struct descriptor_data *d, const char *word, const char *args);

/*
 * If input accepts what was offered on the line before, puts that command in
 * input (of MAX_INPUT_LENGTH) and returns 1. Any other line drops the offer.
 */
int suggest_confirm(struct descriptor_data *d, char *input, int aliased);
