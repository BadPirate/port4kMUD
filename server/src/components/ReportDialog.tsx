import { useState, type FormEvent } from 'react'
import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import Modal from 'react-bootstrap/Modal'
import Spinner from 'react-bootstrap/Spinner'
import { MAX_REPORT_LENGTH } from '../utils/portal-types'

interface ReportDialogProps {
  /** The address of whoever is signed in, to start with. */
  email?: string
  onClose: () => void
}

const NOT_SENT = 'Your report could not be sent. Please try again later.'

/** Asks what is wrong and hands it to the server, which sends it on. */
const ReportDialog = ({ email: accountEmail, onClose }: ReportDialogProps) => {
  const [text, setText] = useState('')
  const [email, setEmail] = useState(accountEmail ?? '')
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<{ issue: string | null } | null>(null)
  const [error, setError] = useState('')

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!text.trim() || sending) return

    setSending(true)
    setError('')
    try {
      const response = await fetch('/api/portal/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, email }),
      })
      const answer = await response.json()
      if (response.ok) setSent({ issue: answer.issue ?? null })
      else setError(answer.error || NOT_SENT)
    } catch (err) {
      console.error('Could not send a report:', err)
      setError(NOT_SENT)
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal
      show
      centered
      onHide={onClose}
      aria-labelledby="report-title"
      data-testid="report-dialog"
    >
      <Modal.Header closeButton>
        <Modal.Title id="report-title" as="h2" className="h5">
          Report a problem
        </Modal.Title>
      </Modal.Header>
      {sent ? (
        <>
          <Modal.Body data-testid="report-sent">
            <p className="mb-0" role="status">
              Thank you! Your report has arrived.
              {sent.issue && (
                <>
                  {' '}
                  Its number is <strong>{sent.issue}</strong>.
                </>
              )}
            </p>
          </Modal.Body>
          <Modal.Footer>
            <Button onClick={onClose}>Close</Button>
          </Modal.Footer>
        </>
      ) : (
        <Form onSubmit={submit}>
          <Modal.Body>
            <Form.Group controlId="report-text">
              <Form.Label>What went wrong, or what would you like to see?</Form.Label>
              <Form.Control
                as="textarea"
                rows={5}
                value={text}
                required
                autoFocus
                maxLength={MAX_REPORT_LENGTH}
                data-testid="report-text"
                onChange={(event) => setText(event.target.value)}
              />
              <Form.Text>Please leave out passwords.</Form.Text>
            </Form.Group>
            <Form.Group controlId="report-email" className="mt-3">
              <Form.Label>Email address (optional)</Form.Label>
              <Form.Control
                type="email"
                value={email}
                autoComplete="email"
                placeholder="you@example.com"
                data-testid="report-email"
                onChange={(event) => setEmail(event.target.value)}
              />
              <Form.Text>Only if you would like to hear back.</Form.Text>
            </Form.Group>
            {error && (
              <p className="text-danger mt-3 mb-0" role="alert">
                {error}
              </p>
            )}
          </Modal.Body>
          <Modal.Footer>
            <Button type="button" variant="link" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={sending} data-testid="report-submit">
              {sending ? <Spinner animation="border" size="sm" role="status" /> : 'Send report'}
            </Button>
          </Modal.Footer>
        </Form>
      )}
    </Modal>
  )
}

export default ReportDialog
