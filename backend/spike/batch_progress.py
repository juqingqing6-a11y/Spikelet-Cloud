"""Session-scoped discovery of batch work in the existing single web process."""
import threading
import time


class BatchCancelled(Exception):
    """Raised only at a safe batch boundary, never inside model inference."""


class BatchProgress:
    def __init__(self, clock=time.time, retention=3600):
        self.clock = clock
        self.retention = retention
        self.lock = threading.RLock()
        self.states = {}
        self.active = {}
        self.latest = {}

    def _expire(self):
        now = self.clock()
        for key, state in list(self.states.items()):
            if state.get('done') and now - state['ts'] > self.retention:
                self.states.pop(key, None)
                session = key.split(':', 1)[0]
                if self.latest.get(session) == key:
                    self.latest.pop(session, None)

    def claim(self, session, task, model, total, *, owner):
        with self.lock:
            self._expire()
            if session in self.active:
                return False, self.get(self.active[session])
            key = session + ':' + task
            self.active[session] = self.latest[session] = key
            self.states[key] = {}
            self.update(key, task_id=task, model=model, _owner=owner, status='queued', phase='queued',
                        current_file='', index=0, total=total, progress=0,
                        results=[], error='', done=False, cancel_requested=False)
            return True, self.get(key)

    def request_cancel(self, session, task, owner):
        with self.lock:
            state = self.get(session + ':' + task)
            if not state or state.get('_owner') != owner:
                return None
            if not state.get('done') and not state.get('cancel_requested'):
                self.update(session + ':' + task, cancel_requested=True,
                            cancel_requested_at=self.clock())
            return self.get(session + ':' + task)

    def release(self, session, task):
        with self.lock:
            if self.active.get(session) == session + ':' + task:
                self.active.pop(session, None)

    def request_reset(self, session, task, owner):
        """Dismiss a completed task from auto-discovery, retaining its files/state."""
        with self.lock:
            state = self.get(session + ':' + task)
            if not state or state.get('_owner') != owner:
                return 'missing', {}
            key = self.active.get(session) or self.latest.get(session)
            current = self.get(key) if key else state
            if current.get('_owner') != owner:
                return 'missing', {}
            if session in self.active or not state.get('done'):
                return 'busy', current
            if key and key != session + ':' + task:
                return 'changed', current
            self.latest.pop(session, None)
            return 'reset', state

    def update(self, key, **values):
        with self.lock:
            self._expire()
            now = self.clock()
            state = self.states.setdefault(key, {})
            state.setdefault('started_at', now)
            if values.get('status') == 'running':
                state.setdefault('running_at', now)
            if values.get('index', state.get('index')) != state.get('index'):
                state['image_started_at'] = now
            state.update(values)
            state['ts'] = now

    def get(self, key):
        with self.lock:
            self._expire()
            return self.states.get(key, {}).copy()

    def discover(self, session):
        with self.lock:
            return self.get(self.active.get(session) or self.latest.get(session))

    def is_latest(self, session, task):
        with self.lock:
            return self.latest.get(session) == session + ':' + task

    def clear(self, key):
        with self.lock:
            self.states.pop(key, None)

    def public(self, state):
        return {**{key: value for key, value in state.items() if not key.startswith('_')},
                'server_time': self.clock()}
