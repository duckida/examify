import type { MarkRecord } from '../types';

interface Props {
  marks: MarkRecord[];
}

export default function ScoreSection({ marks }: Props) {
  const totalScore = marks.reduce((sum, m) => sum + m.result.score, 0);
  const totalMarks = marks.reduce((sum, m) => sum + m.result.totalMarks, 0);
  const percentage = totalMarks > 0 ? Math.round((totalScore / totalMarks) * 100) : 0;
  const pagesMarked = marks.length;

  return (
    <div className="score-section">
      <div className="score-section-label">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
        </svg>
        <span>Paper Score</span>
      </div>
      <div className="score-section-main">
        <span className="score-section-value">{totalScore}</span>
        <span className="score-section-divider">/</span>
        <span className="score-section-total">{totalMarks}</span>
      </div>
      <div className="score-section-meta">
        {totalMarks > 0 ? (
          <>
            <span className="score-section-percentage">{percentage}%</span>
            <span className="score-section-pages">
              {pagesMarked} page{pagesMarked !== 1 ? 's' : ''}
            </span>
          </>
        ) : (
          <span className="score-section-pages">Not marked</span>
        )}
      </div>
    </div>
  );
}
