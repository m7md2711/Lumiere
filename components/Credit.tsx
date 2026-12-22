/** Who built the system. Shown at the foot of every page, never on printed posters. */
export default function Credit({ className = "" }: { className?: string }) {
  return (
    <footer dir="ltr" lang="en" className={`no-print text-center text-xs text-slate-500 ${className}`}>
      This system is fully developed by <span className="whitespace-nowrap text-clinic-700">Eng. Mohamed Yasser</span>
    </footer>
  );
}
