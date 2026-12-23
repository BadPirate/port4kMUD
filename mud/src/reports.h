/* *************************************************************************
*   File: reports.h				     Addition to CircleMUD *
*  Usage: Hands problem reports to the web server, which sends them on to  *
*         Kaido, the support system. See reports.c.                        *
************************************************************************* */

#define REPORT_OFF	0	/* reporting is not configured             */
#define REPORT_QUEUED	1	/* the player will hear how it went        */
#define REPORT_FAILED	2	/* could not even be handed over           */

/* A player's report. "kind" is the command; "saved" says whether the text
 * is in the command's own file, for the message if sending fails. */
int	report_player(struct char_data *ch, const char *kind, const char *text,
		      int saved);

/* Starting, stopping, and the regular work in between. */
void	report_start(void);
void	report_stop(void);
void	report_pulse(void);
void	report_flush(void);

/* For signal handlers: these only write to memory. */
void	report_stop_from_signal(void);
void	report_abort_from_signal(void);

/* What the game is working on, for the reports about errors and crashes.
 * Numbers are virtual ones; -1 where there is none. */
void	report_doing(const char *what, int zone, int room, int mob, int obj);

/* Every line of the log passes through here; a SYSERR also makes a report. */
void	report_log_line(const char *line);
